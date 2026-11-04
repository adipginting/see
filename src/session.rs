//! Opaque cookie sessions plus double-submit CSRF.
//!
//! The session cookie is HttpOnly; the CSRF cookie is deliberately readable by
//! the SPA, which echoes it in the `X-CSRF` header. A cross-site attacker can do
//! neither read the cookie (same-origin policy) nor set the custom header
//! (preflight), so a match is good evidence the request is same-origin.

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::HeaderMap;
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};

use crate::auth::token_hash;
use crate::error::AppError;
use crate::models::User;
use crate::state::AppState;

pub const SESSION_COOKIE: &str = "see_session";
pub const CSRF_COOKIE: &str = "see_csrf";

pub fn session_cookie(state: &AppState, token: String) -> Cookie<'static> {
    Cookie::build((SESSION_COOKIE, token))
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(state.config.cookie_secure)
        .path("/")
        .max_age(time::Duration::days(state.config.session_ttl_days))
        .build()
}

pub fn csrf_cookie(state: &AppState, token: String) -> Cookie<'static> {
    Cookie::build((CSRF_COOKIE, token))
        .http_only(false)
        .same_site(SameSite::Lax)
        .secure(state.config.cookie_secure)
        .path("/")
        .max_age(time::Duration::days(state.config.session_ttl_days))
        .build()
}

pub fn clear_session_cookie() -> Cookie<'static> {
    Cookie::build((SESSION_COOKIE, ""))
        .path("/")
        .max_age(time::Duration::seconds(0))
        .build()
}

pub fn clear_csrf_cookie() -> Cookie<'static> {
    Cookie::build((CSRF_COOKIE, ""))
        .path("/")
        .max_age(time::Duration::seconds(0))
        .build()
}

/// Required on authenticated, state-changing requests.
pub fn check_csrf(headers: &HeaderMap, jar: &CookieJar) -> Result<(), AppError> {
    let cookie = jar.get(CSRF_COOKIE).map(|c| c.value().to_owned());
    let header = headers
        .get("x-csrf")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    match (cookie, header) {
        (Some(c), Some(h)) if !c.is_empty() && c == h => Ok(()),
        _ => Err(AppError::Forbidden),
    }
}

pub fn session_token(jar: &CookieJar) -> Option<String> {
    jar.get(SESSION_COOKIE)
        .map(|c| c.value().to_owned())
        .filter(|v| !v.is_empty())
}

/// Extractor: resolves the session cookie to a user, or 401.
pub struct AuthUser(pub User);

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let jar = CookieJar::from_headers(&parts.headers);
        let token = session_token(&jar).ok_or(AppError::Unauthorized)?;
        let hash = token_hash(&token);

        let user = sqlx::query_as::<_, User>(
            "select u.id, u.email, u.handle, u.display_name, u.password_hash, u.role, u.created_at
             from sessions s
             join users u on u.id = s.user_id
             where s.token_hash = $1 and s.expires_at > now() and u.disabled_at is null",
        )
        .bind(&hash)
        .fetch_optional(&state.db)
        .await?;

        user.map(AuthUser).ok_or(AppError::Unauthorized)
    }
}
