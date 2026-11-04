//! Media bytes. Content-addressed and immutable, but access is per-photo:
//! community photos are visible to any member; private ones only to the owner.
//! Unauthorized requests return 404 (not 403) so existence is not leaked.

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, HeaderValue};
use axum::response::Response;
use uuid::Uuid;

use crate::error::AppError;
use crate::session::AuthUser;
use crate::state::AppState;
use crate::storage;
use crate::util;

async fn can_view(state: &AppState, user_id: Uuid, sha_bytes: &[u8]) -> Result<bool, AppError> {
    let ok: bool = sqlx::query_scalar(
        "select exists(
            select 1 from photos
            where blob_sha256 = $1 and deleted_at is null
              and (visibility = 'community' or owner_id = $2))",
    )
    .bind(sha_bytes)
    .bind(user_id)
    .fetch_one(&state.db)
    .await?;
    Ok(ok)
}

pub async fn original(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((_aa, sha_hex)): Path<(String, String)>,
) -> Result<Response, AppError> {
    let sha_bytes = util::unhex(&sha_hex).ok_or(AppError::NotFound)?;
    if !can_view(&state, auth.0.id, &sha_bytes).await? {
        return Err(AppError::NotFound);
    }

    let meta: Option<(String, String)> = sqlx::query_as(
        "select b.mime, p.original_filename
         from photos p join blobs b on b.sha256 = p.blob_sha256
         where p.blob_sha256 = $1 and p.deleted_at is null
         order by p.created_at limit 1",
    )
    .bind(&sha_bytes)
    .fetch_optional(&state.db)
    .await?;
    let Some((mime, filename)) = meta else {
        return Err(AppError::NotFound);
    };

    let bytes = state
        .storage
        .get_primary(&storage::original_key(&sha_hex))
        .await
        .map_err(|_| AppError::NotFound)?;

    let mut res = Response::new(Body::from(bytes));
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream")),
    );
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=31536000, immutable"),
    );
    res.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"{}\"", sanitize(&filename)))
            .unwrap_or(HeaderValue::from_static("attachment")),
    );
    Ok(res)
}

pub async fn derivative(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((_aa, sha_hex, file)): Path<(String, String, String)>,
) -> Result<Response, AppError> {
    let variant = file.strip_suffix(".webp").ok_or(AppError::NotFound)?;
    if !matches!(variant, "thumb" | "medium" | "large") {
        return Err(AppError::NotFound);
    }

    let sha_bytes = util::unhex(&sha_hex).ok_or(AppError::NotFound)?;
    if !can_view(&state, auth.0.id, &sha_bytes).await? {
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
    // Immutable: the URL contains the content hash, so a change means a new URL.
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=31536000, immutable"),
    );
    res.headers_mut().insert(
        header::ETAG,
        HeaderValue::from_str(&format!("\"{sha_hex}\"")).unwrap_or(HeaderValue::from_static("\"x\"")),
    );
    Ok(res)
}

fn sanitize(name: &str) -> String {
    name.chars()
        .filter(|c| !matches!(c, '"' | '\\' | '\r' | '\n'))
        .take(128)
        .collect()
}
