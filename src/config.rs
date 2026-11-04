use std::net::SocketAddr;

use anyhow::Context;

#[derive(Debug, Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub database_url: String,
    /// Local directory backing the `media` PVC.
    pub media_root: String,
    pub public_base_url: String,
    pub web_origin: String,
    /// Set the cookie `Secure` flag (true whenever the public URL is https).
    pub cookie_secure: bool,
    pub session_ttl_days: i64,
    pub invite_ttl_hours: i64,
    /// Present only when replication to S3-compatible storage is configured.
    pub r2: Option<R2Config>,
}

#[derive(Debug, Clone)]
pub struct R2Config {
    pub endpoint: String,
    pub bucket: String,
    pub access_key_id: String,
    pub secret_access_key: String,
}

impl Config {
    pub fn from_env() -> anyhow::Result<Self> {
        let bind = std::env::var("BIND")
            .unwrap_or_else(|_| "0.0.0.0:8080".to_string())
            .parse()
            .context("BIND must be a socket address")?;

        let database_url = std::env::var("DATABASE_URL").context("DATABASE_URL must be set")?;
        let media_root = std::env::var("MEDIA_ROOT").unwrap_or_else(|_| "/data/media".to_string());
        let public_base_url =
            std::env::var("PUBLIC_BASE_URL").unwrap_or_else(|_| "http://localhost:3000".to_string());
        let web_origin =
            std::env::var("WEB_ORIGIN").unwrap_or_else(|_| "http://localhost:3000".to_string());

        let r2 = match (
            std::env::var("R2_ENDPOINT"),
            std::env::var("R2_BUCKET"),
            std::env::var("R2_ACCESS_KEY_ID"),
            std::env::var("R2_SECRET_ACCESS_KEY"),
        ) {
            (Ok(endpoint), Ok(bucket), Ok(access_key_id), Ok(secret_access_key)) => Some(R2Config {
                endpoint,
                bucket,
                access_key_id,
                secret_access_key,
            }),
            _ => None,
        };

        let cookie_secure = public_base_url.starts_with("https://");
        let session_ttl_days = std::env::var("SESSION_TTL_DAYS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(30);
        let invite_ttl_hours = std::env::var("INVITE_TTL_HOURS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(168);

        Ok(Self {
            bind,
            database_url,
            media_root,
            public_base_url,
            web_origin,
            cookie_secure,
            session_ttl_days,
            invite_ttl_hours,
            r2,
        })
    }
}
