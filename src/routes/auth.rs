use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::Json;
use axum_extra::extract::cookie::CookieJar;
use chrono::{Duration, Utc};
use serde::Deserialize;
use uuid::Uuid;

use crate::auth::{hash_password, new_token, token_hash, verify_password};
use crate::error::AppError;
use crate::ids;
use crate::models::{User, UserDto};
use crate::ratelimit;
use crate::session::{self, AuthUser};
use crate::state::AppState;

/// Behind Traefik, the client address arrives in `X-Forwarded-For`.
fn client_ip(headers: &HeaderMap) -> String {
    headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(|s| s.trim().to_string())
        .or_else(|| {
            headers
                .get("x-real-ip")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "unknown".to_string())
}

#[derive(Deserialize)]
pub struct LoginBody {
    pub email: String,
    pub password: String,
}

pub async fn login(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Result<(CookieJar, Json<UserDto>), AppError> {
    let limiter = ratelimit::login_limiter();
    let ip_key = format!("ip:{}", client_ip(&headers));
    let email_key = format!("email:{}", body.email.trim().to_lowercase());
    if let Err(retry) = limiter.check(&ip_key).and_then(|()| limiter.check(&email_key)) {
        return Err(AppError::TooManyRequests(retry.as_secs().max(1)));
    }

    let user = sqlx::query_as::<_, User>(
        "select id, email, handle, display_name, password_hash, role, created_at
         from users where lower(email) = lower($1) and disabled_at is null",
    )
    .bind(body.email.trim())
    .fetch_optional(&state.db)
    .await?;

    // Do comparable work on a miss so timing does not reveal which emails exist.
    let Some(user) = user else {
        let _ = hash_password(&body.password);
        limiter.record_failure(&ip_key);
        limiter.record_failure(&email_key);
        return Err(AppError::Unauthorized);
    };

    if !verify_password(&body.password, &user.password_hash) {
        limiter.record_failure(&ip_key);
        limiter.record_failure(&email_key);
        return Err(AppError::Unauthorized);
    }

    limiter.clear(&ip_key);
    limiter.clear(&email_key);

    let token = new_token();
    sqlx::query(
        "insert into sessions (id, user_id, token_hash, user_agent, expires_at)
         values ($1, $2, $3, $4, $5)",
    )
    .bind(ids::new_id())
    .bind(user.id)
    .bind(token_hash(&token))
    .bind(
        headers
            .get(header::USER_AGENT)
            .and_then(|v| v.to_str().ok()),
    )
    .bind(Utc::now() + Duration::days(state.config.session_ttl_days))
    .execute(&state.db)
    .await?;

    let csrf = new_token();
    let jar = jar
        .add(session::session_cookie(&state, token))
        .add(session::csrf_cookie(&state, csrf));

    Ok((jar, Json(UserDto::from(&user))))
}

pub async fn logout(
    State(state): State<AppState>,
    jar: CookieJar,
    headers: HeaderMap,
    _user: AuthUser,
) -> Result<(CookieJar, StatusCode), AppError> {
    session::check_csrf(&headers, &jar)?;

    if let Some(token) = session::session_token(&jar) {
        sqlx::query("delete from sessions where token_hash = $1")
            .bind(token_hash(&token))
            .execute(&state.db)
            .await?;
    }

    let jar = jar
        .add(session::clear_session_cookie())
        .add(session::clear_csrf_cookie());
    Ok((jar, StatusCode::NO_CONTENT))
}

pub async fn me(user: AuthUser) -> Json<UserDto> {
    Json(UserDto::from(&user.0))
}

#[derive(Deserialize)]
pub struct AcceptInviteBody {
    pub code: String,
    pub email: String,
    pub handle: String,
    pub display_name: String,
    pub password: String,
}

pub async fn accept_invite(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(body): Json<AcceptInviteBody>,
) -> Result<(CookieJar, Json<UserDto>), AppError> {
    if body.password.len() < 12 {
        return Err(AppError::BadRequest(
            "password must be at least 12 characters".to_string(),
        ));
    }

    let handle = body.handle.trim().to_lowercase();
    let valid_handle = (3..=32).contains(&handle.len())
        && handle
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-');
    if !valid_handle {
        return Err(AppError::BadRequest(
            "handle must be 3-32 chars of a-z, 0-9, _ or -".to_string(),
        ));
    }

    let email = body.email.trim().to_lowercase();
    if !email.contains('@') {
        return Err(AppError::BadRequest("invalid email".to_string()));
    }

    let mut tx = state.db.begin().await?;

    let invite_id: Option<Uuid> = sqlx::query_scalar(
        "select id from invites
         where code_hash = $1 and consumed_at is null and expires_at > now()",
    )
    .bind(token_hash(&body.code))
    .fetch_optional(&mut *tx)
    .await?;

    let Some(invite_id) = invite_id else {
        return Err(AppError::BadRequest(
            "invalid or expired invite".to_string(),
        ));
    };

    let taken: bool = sqlx::query_scalar(
        "select exists(select 1 from users where lower(email) = lower($1) or lower(handle) = lower($2))",
    )
    .bind(&email)
    .bind(&handle)
    .fetch_one(&mut *tx)
    .await?;
    if taken {
        return Err(AppError::Conflict(
            "email or handle already taken".to_string(),
        ));
    }

    let display_name = if body.display_name.trim().is_empty() {
        handle.clone()
    } else {
        body.display_name.trim().to_string()
    };

    let user_id = ids::new_id();
    sqlx::query(
        "insert into users (id, email, handle, display_name, password_hash, role)
         values ($1, $2, $3, $4, $5, 'member')",
    )
    .bind(user_id)
    .bind(&email)
    .bind(&handle)
    .bind(&display_name)
    .bind(hash_password(&body.password)?)
    .execute(&mut *tx)
    .await?;

    sqlx::query("update invites set consumed_at = now(), consumed_by = $1 where id = $2")
        .bind(user_id)
        .bind(invite_id)
        .execute(&mut *tx)
        .await?;

    let token = new_token();
    sqlx::query(
        "insert into sessions (id, user_id, token_hash, expires_at) values ($1, $2, $3, $4)",
    )
    .bind(ids::new_id())
    .bind(user_id)
    .bind(token_hash(&token))
    .bind(Utc::now() + Duration::days(state.config.session_ttl_days))
    .execute(&mut *tx)
    .await?;

    tx.commit().await?;

    let user = sqlx::query_as::<_, User>(
        "select id, email, handle, display_name, password_hash, role, created_at
         from users where id = $1",
    )
    .bind(user_id)
    .fetch_one(&state.db)
    .await?;

    let csrf = new_token();
    let jar = jar
        .add(session::session_cookie(&state, token))
        .add(session::csrf_cookie(&state, csrf));

    Ok((jar, Json(UserDto::from(&user))))
}
