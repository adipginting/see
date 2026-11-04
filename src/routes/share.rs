//! Read-only public share links.
//!
//! Only `community` content can be shared — a `private` photo cannot be exposed
//! even by its owner (flip it to community first). Share views serve derivatives
//! only, never originals, and links are expiring and revocable.

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::Json;
use axum_extra::extract::cookie::CookieJar;
use chrono::{Duration, Utc};
use uuid::Uuid;

use crate::auth::{new_token, token_hash};
use crate::error::AppError;
use crate::ids;
use crate::models::{
    CreateShareLink, PhotoDto, PhotoRow, ShareLinkResponse, ShareView, SharedBoardInfo,
};
use crate::routes::photos::PHOTO_SELECT;
use crate::session::{self, AuthUser};
use crate::state::AppState;
use crate::storage;
use crate::util;

#[derive(sqlx::FromRow)]
struct LinkRow {
    id: Uuid,
    scope: String,
    photo_id: Option<Uuid>,
    board_id: Option<Uuid>,
}

async fn lookup(state: &AppState, token: &str) -> Result<Option<LinkRow>, AppError> {
    Ok(sqlx::query_as::<_, LinkRow>(
        "select id, scope, photo_id, board_id
           from share_links
          where token_hash = $1 and revoked_at is null
            and (expires_at is null or expires_at > now())",
    )
    .bind(token_hash(token))
    .fetch_optional(&state.db)
    .await?)
}

pub async fn create(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    Json(body): Json<CreateShareLink>,
) -> Result<(StatusCode, Json<ShareLinkResponse>), AppError> {
    session::check_csrf(&headers, &jar)?;

    let token = new_token();
    let expires_at = Utc::now() + Duration::days(30);
    let link_id = ids::new_id();

    match body.scope.as_str() {
        "photo" => {
            // Public content only: private photos are never shareable.
            let ok: bool = sqlx::query_scalar(
                "select exists(
                    select 1 from photos
                    where id = $1 and deleted_at is null and visibility = 'community')",
            )
            .bind(body.id)
            .fetch_one(&state.db)
            .await?;
            if !ok {
                return Err(AppError::NotFound);
            }
            sqlx::query(
                "insert into share_links (id, token_hash, scope, photo_id, created_by, expires_at)
                 values ($1, $2, 'photo', $3, $4, $5)",
            )
            .bind(link_id)
            .bind(token_hash(&token))
            .bind(body.id)
            .bind(auth.0.id)
            .bind(expires_at)
            .execute(&state.db)
            .await?;
        }
        "board" => {
            let ok: bool = sqlx::query_scalar(
                "select exists(select 1 from boards where id = $1 and deleted_at is null)",
            )
            .bind(body.id)
            .fetch_one(&state.db)
            .await?;
            if !ok {
                return Err(AppError::NotFound);
            }
            sqlx::query(
                "insert into share_links (id, token_hash, scope, board_id, created_by, expires_at)
                 values ($1, $2, 'board', $3, $4, $5)",
            )
            .bind(link_id)
            .bind(token_hash(&token))
            .bind(body.id)
            .bind(auth.0.id)
            .bind(expires_at)
            .execute(&state.db)
            .await?;
        }
        _ => return Err(AppError::BadRequest("scope must be 'photo' or 'board'".to_string())),
    }

    Ok((
        StatusCode::CREATED,
        Json(ShareLinkResponse {
            url: format!("{}/s/{}", state.config.public_base_url, token),
            token,
            scope: body.scope,
            expires_at,
        }),
    ))
}

pub async fn view(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> Result<Json<ShareView>, AppError> {
    let link = lookup(&state, &token).await?.ok_or(AppError::NotFound)?;

    sqlx::query("update share_links set view_count = view_count + 1 where id = $1")
        .bind(link.id)
        .execute(&state.db)
        .await?;

    match link.scope.as_str() {
        "photo" => {
            let photo_id = link.photo_id.ok_or(AppError::NotFound)?;
            let row = sqlx::query_as::<_, PhotoRow>(&format!(
                "{PHOTO_SELECT} where p.id = $1 and p.deleted_at is null and p.visibility = 'community'"
            ))
            .bind(photo_id)
            .fetch_optional(&state.db)
            .await?
            .ok_or(AppError::NotFound)?;
            Ok(Json(ShareView {
                scope: "photo".to_string(),
                board: None,
                photo: Some(PhotoDto::from_row_shared(row, &token)),
                photos: Vec::new(),
            }))
        }
        "board" => {
            let board_id = link.board_id.ok_or(AppError::NotFound)?;
            let board: Option<(Uuid, String, Option<String>)> = sqlx::query_as(
                "select id, name, description from boards
                 where id = $1 and deleted_at is null",
            )
            .bind(board_id)
            .fetch_optional(&state.db)
            .await?;
            let (id, name, description) = board.ok_or(AppError::NotFound)?;

            let rows = sqlx::query_as::<_, PhotoRow>(&format!(
                "{PHOTO_SELECT}
                 join board_photos bp on bp.photo_id = p.id
                 where bp.board_id = $1 and p.deleted_at is null and p.visibility = 'community'
                 order by bp.position nulls last, bp.added_at desc"
            ))
            .bind(board_id)
            .fetch_all(&state.db)
            .await?;

            Ok(Json(ShareView {
                scope: "board".to_string(),
                board: Some(SharedBoardInfo {
                    id,
                    name,
                    description,
                }),
                photo: None,
                photos: rows
                    .into_iter()
                    .map(|r| PhotoDto::from_row_shared(r, &token))
                    .collect(),
            }))
        }
        _ => Err(AppError::NotFound),
    }
}

/// Token-scoped derivative bytes for the public share view.
pub async fn media(
    State(state): State<AppState>,
    Path((token, _aa, sha_hex, file)): Path<(String, String, String, String)>,
) -> Result<Response, AppError> {
    let variant = file.strip_suffix(".webp").ok_or(AppError::NotFound)?;
    if !matches!(variant, "thumb" | "medium" | "large") {
        return Err(AppError::NotFound);
    }

    let link = lookup(&state, &token).await?.ok_or(AppError::NotFound)?;
    let sha_bytes = util::unhex(&sha_hex).ok_or(AppError::NotFound)?;

    let allowed: bool = match link.scope.as_str() {
        "photo" => sqlx::query_scalar(
            "select exists(
                select 1 from photos
                where id = $1 and blob_sha256 = $2
                  and deleted_at is null and visibility = 'community')",
        )
        .bind(link.photo_id)
        .bind(&sha_bytes)
        .fetch_one(&state.db)
        .await?,
        "board" => sqlx::query_scalar(
            "select exists(
                select 1 from board_photos bp
                join photos p on p.id = bp.photo_id
                where bp.board_id = $1 and p.blob_sha256 = $2
                  and p.deleted_at is null and p.visibility = 'community')",
        )
        .bind(link.board_id)
        .bind(&sha_bytes)
        .fetch_one(&state.db)
        .await?,
        _ => false,
    };
    if !allowed {
        return Err(AppError::NotFound);
    }

    let bytes = state
        .storage
        .get_primary(&storage::derivative_key(&sha_hex, variant))
        .await
        .map_err(|_| AppError::NotFound)?;

    let mut res = Response::new(Body::from(bytes));
    res.headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("image/webp"));
    // Short TTL: the bytes are immutable, but the token can be revoked.
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=300"),
    );
    Ok(res)
}
