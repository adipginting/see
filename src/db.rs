use std::time::Duration;

use anyhow::Context;
use sqlx::postgres::{PgPool, PgPoolOptions};

pub async fn connect(database_url: &str) -> anyhow::Result<PgPool> {
    PgPoolOptions::new()
        .max_connections(10)
        .acquire_timeout(Duration::from_secs(5))
        .connect(database_url)
        .await
        .context("connecting to Postgres")
}

/// Migrations run under a session advisory lock so that a rolling restart of
/// api + worker never races. Single writer, idempotent.
pub async fn migrate(pool: &PgPool) -> anyhow::Result<()> {
    const LOCK_KEY: i64 = 0x5ee0_5ee0;

    let mut conn = pool.acquire().await.context("acquiring migration connection")?;
    sqlx::query("select pg_advisory_lock($1)")
        .bind(LOCK_KEY)
        .execute(&mut *conn)
        .await
        .context("acquiring migration advisory lock")?;

    let result = sqlx::migrate!("./migrations").run(&mut *conn).await;

    let _ = sqlx::query("select pg_advisory_unlock($1)")
        .bind(LOCK_KEY)
        .execute(&mut *conn)
        .await;

    result.context("running migrations")?;
    Ok(())
}

pub async fn ping(pool: &PgPool) -> anyhow::Result<()> {
    sqlx::query("select 1").execute(pool).await?;
    Ok(())
}
