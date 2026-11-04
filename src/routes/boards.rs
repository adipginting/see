//! Boards are collections, not access control (Q13 = C): every member can view
//! any board, and adding a photo to a board never changes the photo's visibility.
//! Only the board owner can rename, delete, or add/remove photos.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use axum_extra::extract::cookie::CookieJar;
use uuid::Uuid;

use crate::error::AppError;
use crate::ids;
use crate::models::{AddPhotoToBoard, BoardDetail, BoardDto, CreateBoard, PhotoDto, PhotoRow, UpdateBoard};
use crate::routes::photos::PHOTO_SELECT;
use crate::session::{self, AuthUser};
use crate::state::AppState;

/// `$1` is always the viewer id (used to filter photo visibility/counts).
const BOARD_SELECT: &str = "select b.id, b.owner_id, b.name, b.description, b.created_at, b.updated_at,
        (select count(*)
           from board_photos bp
           join photos p on p.id = bp.photo_id
          where bp.board_id = b.id and p.deleted_at is null
            and (p.visibility = 'community' or p.owner_id = $1)) as photo_count
     from boards b";

async fn load_board(state: &AppState, viewer: Uuid, id: Uuid) -> Result<BoardDto, AppError> {
    sqlx::query_as::<_, BoardDto>(&format!("{BOARD_SELECT} where b.id = $2 and b.deleted_at is null"))
        .bind(viewer)
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(AppError::NotFound)
}

async fn ensure_owner(state: &AppState, user_id: Uuid, board_id: Uuid) -> Result<(), AppError> {
    let owner: Option<Uuid> =
        sqlx::query_scalar("select owner_id from boards where id = $1 and deleted_at is null")
            .bind(board_id)
            .fetch_optional(&state.db)
            .await?;
    match owner {
        Some(o) if o == user_id => Ok(()),
        Some(_) => Err(AppError::Forbidden),
        None => Err(AppError::NotFound),
    }
}

pub async fn list(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<Vec<BoardDto>>, AppError> {
    let rows = sqlx::query_as::<_, BoardDto>(&format!(
        "{BOARD_SELECT} where b.deleted_at is null order by b.updated_at desc limit 200"
    ))
    .bind(auth.0.id)
    .fetch_all(&state.db)
    .await?;
    Ok(Json(rows))
}

pub async fn create(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    Json(body): Json<CreateBoard>,
) -> Result<(StatusCode, Json<BoardDto>), AppError> {
    session::check_csrf(&headers, &jar)?;

    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(AppError::BadRequest(
            "board name must be 1-80 characters".to_string(),
        ));
    }
    let description = body
        .description
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty());

    let id = ids::new_id();
    sqlx::query("insert into boards (id, owner_id, name, description) values ($1, $2, $3, $4)")
        .bind(id)
        .bind(auth.0.id)
        .bind(name)
        .bind(description)
        .execute(&state.db)
        .await?;

    let board = load_board(&state, auth.0.id, id).await?;
    Ok((StatusCode::CREATED, Json(board)))
}

pub async fn detail(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<BoardDetail>, AppError> {
    let board = load_board(&state, auth.0.id, id).await?;

    let photos = sqlx::query_as::<_, PhotoRow>(&format!(
        "{PHOTO_SELECT}
         join board_photos bp on bp.photo_id = p.id
         where bp.board_id = $1 and p.deleted_at is null
           and (p.visibility = 'community' or p.owner_id = $2)
         order by bp.position nulls last, bp.added_at desc"
    ))
    .bind(id)
    .bind(auth.0.id)
    .fetch_all(&state.db)
    .await?;

    Ok(Json(BoardDetail {
        board,
        photos: photos.into_iter().map(PhotoDto::from_row).collect(),
    }))
}

pub async fn update(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<UpdateBoard>,
) -> Result<Json<BoardDto>, AppError> {
    session::check_csrf(&headers, &jar)?;
    ensure_owner(&state, auth.0.id, id).await?;

    let name = body
        .name
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty());
    if let Some(n) = &name {
        if n.chars().count() > 80 {
            return Err(AppError::BadRequest(
                "board name must be 1-80 characters".to_string(),
            ));
        }
    }
    let description = body.description.map(|d| d.trim().to_string());

    sqlx::query(
        "update boards
         set name = coalesce($2, name),
             description = coalesce($3, description),
             updated_at = now()
         where id = $1 and deleted_at is null",
    )
    .bind(id)
    .bind(&name)
    .bind(&description)
    .execute(&state.db)
    .await?;

    Ok(Json(load_board(&state, auth.0.id, id).await?))
}

pub async fn delete(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, AppError> {
    session::check_csrf(&headers, &jar)?;
    ensure_owner(&state, auth.0.id, id).await?;

    // Join rows cascade; the photos themselves survive (they just become unfiled).
    sqlx::query("update boards set deleted_at = now() where id = $1")
        .bind(id)
        .execute(&state.db)
        .await?;

    Ok(StatusCode::NO_CONTENT)
}

pub async fn add_photo(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<AddPhotoToBoard>,
) -> Result<StatusCode, AppError> {
    session::check_csrf(&headers, &jar)?;
    ensure_owner(&state, auth.0.id, id).await?;

    // You may add any photo you can see: community, or your own private one.
    let visible: bool = sqlx::query_scalar(
        "select exists(
            select 1 from photos
            where id = $1 and deleted_at is null
              and (visibility = 'community' or owner_id = $2))",
    )
    .bind(body.photo_id)
    .bind(auth.0.id)
    .fetch_one(&state.db)
    .await?;
    if !visible {
        return Err(AppError::NotFound);
    }

    sqlx::query(
        "insert into board_photos (board_id, photo_id, added_by) values ($1, $2, $3)
         on conflict do nothing",
    )
    .bind(id)
    .bind(body.photo_id)
    .bind(auth.0.id)
    .execute(&state.db)
    .await?;

    sqlx::query("update boards set updated_at = now() where id = $1")
        .bind(id)
        .execute(&state.db)
        .await?;

    Ok(StatusCode::NO_CONTENT)
}

pub async fn remove_photo(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    Path((id, photo_id)): Path<(Uuid, Uuid)>,
) -> Result<StatusCode, AppError> {
    session::check_csrf(&headers, &jar)?;
    ensure_owner(&state, auth.0.id, id).await?;

    sqlx::query("delete from board_photos where board_id = $1 and photo_id = $2")
        .bind(id)
        .bind(photo_id)
        .execute(&state.db)
        .await?;

    Ok(StatusCode::NO_CONTENT)
}
