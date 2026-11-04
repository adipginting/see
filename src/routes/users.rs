use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use axum_extra::extract::cookie::CookieJar;
use chrono::{Duration, Utc};
use uuid::Uuid;

use crate::auth::{hash_password, new_token, token_hash, verify_password};
use crate::error::AppError;
use crate::ids;
use crate::models::{Actor, ChangePassword, UpdateProfile, User, UserDto};
use crate::session::{self, AuthUser};
use crate::state::AppState;

/// Member-visible profile (no email).
pub async fn get_user(
    State(state): State<AppState>,
    _auth: AuthUser,
    Path(id): Path<Uuid>,
) -> Result<Json<Actor>, AppError> {
    let row: Option<(Uuid, String, String)> = sqlx::query_as(
        "select id, handle, display_name from users where id = $1 and disabled_at is null",
    )
    .bind(id)
    .fetch_optional(&state.db)
    .await?;
    let (id, handle, display_name) = row.ok_or(AppError::NotFound)?;
    Ok(Json(Actor {
        id,
        handle,
        display_name,
    }))
}

pub async fn update_me(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    Json(body): Json<UpdateProfile>,
) -> Result<Json<UserDto>, AppError> {
    session::check_csrf(&headers, &jar)?;

    let display_name = body
        .display_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(name) = &display_name {
        if name.chars().count() > 60 {
            return Err(AppError::BadRequest(
                "display name must be 1-60 characters".to_string(),
            ));
        }
    }

    let handle = body
        .handle
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    if let Some(h) = &handle {
        let valid = (3..=32).contains(&h.len())
            && h.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
        if !valid {
            return Err(AppError::BadRequest(
                "handle must be 3-32 chars of a-z, 0-9, _ or -".to_string(),
            ));
        }
        let taken: bool = sqlx::query_scalar(
            "select exists(select 1 from users where lower(handle) = lower($1) and id <> $2)",
        )
        .bind(h)
        .bind(auth.0.id)
        .fetch_one(&state.db)
        .await?;
        if taken {
            return Err(AppError::Conflict("handle already taken".to_string()));
        }
    }

    sqlx::query(
        "update users
         set display_name = coalesce($2, display_name),
             handle = coalesce($3, handle)
         where id = $1",
    )
    .bind(auth.0.id)
    .bind(&display_name)
    .bind(&handle)
    .execute(&state.db)
    .await?;

    let user = sqlx::query_as::<_, User>(
        "select id, email, handle, display_name, password_hash, role, created_at
         from users where id = $1",
    )
    .bind(auth.0.id)
    .fetch_one(&state.db)
    .await?;

    Ok(Json(UserDto::from(&user)))
}

/// Changing the password revokes every session and issues a fresh one for this
/// client, so other devices are logged out but the current one is not.
pub async fn change_password(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    auth: AuthUser,
    Json(body): Json<ChangePassword>,
) -> Result<(CookieJar, StatusCode), AppError> {
    session::check_csrf(&headers, &jar)?;

    if body.new_password.len() < 12 {
        return Err(AppError::BadRequest(
            "password must be at least 12 characters".to_string(),
        ));
    }

    let current_hash: String = sqlx::query_scalar("select password_hash from users where id = $1")
        .bind(auth.0.id)
        .fetch_one(&state.db)
        .await?;
    if !verify_password(&body.current_password, &current_hash) {
        return Err(AppError::Unauthorized);
    }

    let mut tx = state.db.begin().await?;
    sqlx::query("update users set password_hash = $2 where id = $1")
        .bind(auth.0.id)
        .bind(hash_password(&body.new_password)?)
        .execute(&mut *tx)
        .await?;
    sqlx::query("delete from sessions where user_id = $1")
        .bind(auth.0.id)
        .execute(&mut *tx)
        .await?;

    let token = new_token();
    sqlx::query(
        "insert into sessions (id, user_id, token_hash, expires_at) values ($1, $2, $3, $4)",
    )
    .bind(ids::new_id())
    .bind(auth.0.id)
    .bind(token_hash(&token))
    .bind(Utc::now() + Duration::days(state.config.session_ttl_days))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let csrf = new_token();
    let jar = jar
        .add(session::session_cookie(&state, token))
        .add(session::csrf_cookie(&state, csrf));

    Ok((jar, StatusCode::NO_CONTENT))
}
