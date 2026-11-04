use axum::extract::{Multipart, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use axum_extra::extract::cookie::CookieJar;
use bytes::Bytes;
use image::ImageFormat;
use serde::Deserialize;
use uuid::Uuid;

use crate::error::AppError;
use crate::ids;
use crate::jobs;
use crate::models::{PhotoDto, PhotoRow, User};
use crate::session::{self, AuthUser};
use crate::state::AppState;
use crate::storage;
use crate::util;

const MAX_PIXELS: u64 = 80_000_000;

pub(crate) const PHOTO_SELECT: &str = "select p.id, p.owner_id, p.blob_sha256, p.original_filename,
        p.caption, p.alt, p.visibility, p.status, p.created_at,
        b.width, b.height, u.handle as owner_handle, u.display_name as owner_display_name
     from photos p
     join blobs b on b.sha256 = p.blob_sha256
     join users u on u.id = p.owner_id";

async fn load_photo(state: &AppState, id: Uuid) -> Result<PhotoRow, AppError> {
    sqlx::query_as::<_, PhotoRow>(&format!("{PHOTO_SELECT} where p.id = $1 and p.deleted_at is null"))
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(AppError::NotFound)
}

/// Core ingest: sniff, cap, content-address, store original, enqueue derive.
/// Shared by the HTTP handler and integration tests.
pub async fn ingest(
    state: &AppState,
    owner: &User,
    filename: &str,
    visibility: &str,
    data: Bytes,
) -> Result<PhotoDto, AppError> {
    let format = crate::image::sniff_format(&data)?;
    let mime = match format {
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Png => "image/png",
        _ => return Err(AppError::UnsupportedMediaType),
    };

    let (width, height) = crate::image::dimensions(&data)?;
    if (width as u64) * (height as u64) > MAX_PIXELS {
        return Err(AppError::BadRequest("image exceeds 80 megapixels".to_string()));
    }

    let sha_bytes = util::sha256(&data);
    let sha_hex = util::hex(&sha_bytes);

    let mut tx = state.db.begin().await?;
    let (ref_count, replication_status): (i32, String) = sqlx::query_as(
        "insert into blobs (sha256, byte_size, mime, width, height, ref_count)
         values ($1, $2, $3, $4, $5, 1)
         on conflict (sha256) do update set ref_count = blobs.ref_count + 1
         returning ref_count, replication_status",
    )
    .bind(&sha_bytes)
    .bind(data.len() as i64)
    .bind(mime)
    .bind(width as i32)
    .bind(height as i32)
    .fetch_one(&mut *tx)
    .await?;

    let photo_id = ids::new_id();
    sqlx::query(
        "insert into photos (id, owner_id, blob_sha256, original_filename, visibility, status)
         values ($1, $2, $3, $4, $5, 'processing')",
    )
    .bind(photo_id)
    .bind(owner.id)
    .bind(&sha_bytes)
    .bind(filename)
    .bind(visibility)
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    // Content-addressed: only write bytes the first time we see them.
    let key = storage::original_key(&sha_hex);
    if !state.storage.exists_primary(&key).await {
        state
            .storage
            .put_primary(&key, data)
            .await
            .map_err(AppError::Internal)?;
    }
    let _ = ref_count;

    jobs::enqueue_once(&state.db, jobs::DERIVE, &sha_hex)
        .await
        .map_err(AppError::Internal)?;
    if state.storage.replica_enabled() && replication_status != "replicated" {
        jobs::enqueue_once(&state.db, jobs::REPLICATE, &sha_hex)
            .await
            .map_err(AppError::Internal)?;
    }

    load_photo(state, photo_id).await.map(PhotoDto::from_row)
}

pub async fn upload(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<PhotoDto>), AppError> {
    session::check_csrf(&headers, &jar)?;

    let mut file: Option<(String, Bytes)> = None;
    let mut visibility = "community".to_string();

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?
    {
        let name = field.name().map(str::to_string);
        match name.as_deref() {
            Some("visibility") => {
                visibility = field
                    .text()
                    .await
                    .map_err(|e| AppError::BadRequest(e.to_string()))?;
            }
            Some("file") => {
                let filename = field
                    .file_name()
                    .map(str::to_string)
                    .unwrap_or_else(|| "upload".to_string());
                let data = field
                    .bytes()
                    .await
                    .map_err(|e| AppError::BadRequest(e.to_string()))?;
                file = Some((filename, data));
            }
            _ => {
                let _ = field.bytes().await;
            }
        }
    }

    if visibility != "community" && visibility != "private" {
        return Err(AppError::BadRequest(
            "visibility must be 'community' or 'private'".to_string(),
        ));
    }

    let (filename, data) = file.ok_or_else(|| AppError::BadRequest("missing 'file' field".to_string()))?;
    if data.is_empty() {
        return Err(AppError::BadRequest("empty upload".to_string()));
    }

    let dto = ingest(&state, &auth.0, &filename, &visibility, data).await?;
    Ok((StatusCode::ACCEPTED, Json(dto)))
}

#[derive(Deserialize)]
pub struct FeedQuery {
    pub limit: Option<i64>,
}

pub async fn feed(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<FeedQuery>,
) -> Result<Json<Vec<PhotoDto>>, AppError> {
    let limit = q.limit.unwrap_or(60).clamp(1, 100);
    let rows = sqlx::query_as::<_, PhotoRow>(&format!(
        "{PHOTO_SELECT}
         where p.deleted_at is null and (p.visibility = 'community' or p.owner_id = $1)
         order by p.created_at desc, p.id desc
         limit $2"
    ))
    .bind(auth.0.id)
    .bind(limit)
    .fetch_all(&state.db)
    .await?;

    Ok(Json(rows.into_iter().map(PhotoDto::from_row).collect()))
}

pub async fn detail(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<PhotoDto>, AppError> {
    let row = load_photo(&state, id).await?;
    if row.visibility == "private" && row.owner_id != auth.0.id {
        return Err(AppError::NotFound);
    }
    Ok(Json(PhotoDto::from_row(row)))
}

pub async fn delete(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, AppError> {
    session::check_csrf(&headers, &jar)?;

    let row = load_photo(&state, id).await?;
    let is_owner = row.owner_id == auth.0.id;
    let is_admin_community = auth.0.is_admin() && row.visibility == "community";
    if !is_owner && !is_admin_community {
        return Err(AppError::Forbidden);
    }

    let mut tx = state.db.begin().await?;
    sqlx::query("update photos set deleted_at = now() where id = $1 and deleted_at is null")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    let ref_count: i32 =
        sqlx::query_scalar("update blobs set ref_count = ref_count - 1 where sha256 = $1 returning ref_count")
            .bind(&row.blob_sha256)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;

    if ref_count == 0 {
        jobs::enqueue(&state.db, jobs::GC_BLOB, &util::hex(&row.blob_sha256))
            .await
            .map_err(AppError::Internal)?;
    }

    Ok(StatusCode::NO_CONTENT)
}
