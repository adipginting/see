//! See · photo sharing backend.
//!
//! One crate, one binary (`see`) with three subcommands:
//!   * `see api`    — axum HTTP server (JSON API + media bytes)
//!   * `see worker` — drains the Postgres job queue (derive / replicate / gc)
//!   * `see admin`  — bootstrap CLI (first user, invites)

pub mod auth;
pub mod config;
pub mod db;
pub mod error;
pub mod ids;
pub mod image;
pub mod jobs;
pub mod models;
pub mod ratelimit;
pub mod routes;
pub mod session;
pub mod state;
pub mod storage;
pub mod util;

use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

/// Structured logging to stdout only; the container runtime collects it.
pub fn init_tracing() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer().json())
        .init();
}
