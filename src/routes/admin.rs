use axum::extract::State;
use axum::http::HeaderMap;
use axum::Json;
use axum_extra::extract::cookie::CookieJar;
use chrono::{DateTime, Duration, Utc};
use serde::Serialize;

use crate::auth::{new_token, token_hash};
use crate::error::AppError;
use crate::ids;
use crate::session::{self, AuthUser};
use crate::state::AppState;

#[derive(Serialize)]
pub struct InviteResponse {
    /// Returned exactly once; only its sha256 is stored.
    pub code: String,
    pub expires_at: DateTime<Utc>,
}

pub async fn create_invite(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    AuthUser(admin): AuthUser,
) -> Result<Json<InviteResponse>, AppError> {
    session::check_csrf(&headers, &jar)?;

    if !admin.is_admin() {
        return Err(AppError::Forbidden);
    }

    let code = new_token();
    let expires_at = Utc::now() + Duration::hours(state.config.invite_ttl_hours);

    sqlx::query(
        "insert into invites (id, code_hash, created_by, expires_at) values ($1, $2, $3, $4)",
    )
    .bind(ids::new_id())
    .bind(token_hash(&code))
    .bind(admin.id)
    .bind(expires_at)
    .execute(&state.db)
    .await?;

    Ok(Json(InviteResponse { code, expires_at }))
}
