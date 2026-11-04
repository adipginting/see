//! Durable job queue in Postgres, drained with `FOR UPDATE SKIP LOCKED`.
//!
//! A job is *claimed* (short transaction) then processed *outside* the
//! transaction, so a long image decode never holds a row lock. Failures retry
//! with capped exponential backoff until `max_attempts`.

use bytes::Bytes;
use serde_json::{json, Value};
use sqlx::PgPool;

use crate::image::{self, Variant};
use crate::state::AppState;
use crate::storage;
use crate::util;

pub const DERIVE: &str = "derive";
pub const REPLICATE: &str = "replicate";
pub const GC_BLOB: &str = "gc_blob";

#[derive(sqlx::FromRow)]
struct JobRow {
    id: i64,
    kind: String,
    payload: Value,
    attempts: i32,
    max_attempts: i32,
}

pub async fn enqueue(pool: &PgPool, kind: &str, sha_hex: &str) -> anyhow::Result<()> {
    sqlx::query("insert into jobs (kind, payload) values ($1, $2)")
        .bind(kind)
        .bind(json!({ "sha256": sha_hex }))
        .execute(pool)
        .await?;
    Ok(())
}

/// Enqueue unless an identical job is already queued/running (blobs are shared,
/// so two uploads of the same bytes must not derive twice).
pub async fn enqueue_once(pool: &PgPool, kind: &str, sha_hex: &str) -> anyhow::Result<()> {
    let exists: bool = sqlx::query_scalar(
        "select exists(
            select 1 from jobs
            where kind = $1 and status in ('queued','running') and payload->>'sha256' = $2)",
    )
    .bind(kind)
    .bind(sha_hex)
    .fetch_one(pool)
    .await?;
    if !exists {
        enqueue(pool, kind, sha_hex).await?;
    }
    Ok(())
}

/// Claims and processes at most one job. Returns whether work was done.
pub async fn process_once(state: &AppState) -> anyhow::Result<bool> {
    let worker = format!("pid:{}", std::process::id());

    // Reaper: a worker that died mid-job leaves it `running` forever otherwise.
    // The claim is short-lived and processing is idempotent, so requeueing after
    // a generous timeout is safe.
    sqlx::query(
        "update jobs
         set status='queued', locked_at=null, locked_by=null
         where status='running' and locked_at < now() - interval '5 minutes'",
    )
    .execute(&state.db)
    .await?;

    let job = sqlx::query_as::<_, JobRow>(
        "with claimed as (
            select id from jobs
            where status = 'queued' and run_after <= now()
            order by id
            for update skip locked
            limit 1
         )
         update jobs
         set status = 'running', locked_at = now(), locked_by = $1, attempts = jobs.attempts + 1
         from claimed
         where jobs.id = claimed.id
         returning jobs.id, jobs.kind, jobs.payload, jobs.attempts, jobs.max_attempts",
    )
    .bind(&worker)
    .fetch_optional(&state.db)
    .await?;

    let Some(job) = job else {
        return Ok(false);
    };

    let result = match job.kind.as_str() {
        DERIVE => handle_derive(state, &job.payload).await,
        REPLICATE => handle_replicate(state, &job.payload).await,
        GC_BLOB => handle_gc(state, &job.payload).await,
        other => Err(anyhow::anyhow!("unknown job kind: {other}")),
    };

    match result {
        Ok(()) => {
            sqlx::query(
                "update jobs set status='done', finished_at=now(), last_error=null where id=$1",
            )
            .bind(job.id)
            .execute(&state.db)
            .await?;
        }
        Err(e) => {
            let give_up = job.attempts >= job.max_attempts;
            tracing::warn!(job = job.id, kind = %job.kind, give_up, error = %e, "job failed");
            if give_up {
                sqlx::query(
                    "update jobs set status='failed', last_error=$2, finished_at=now() where id=$1",
                )
                .bind(job.id)
                .bind(e.to_string())
                .execute(&state.db)
                .await?;
            } else {
                sqlx::query(
                    "update jobs set status='queued', last_error=$2,
                            run_after = now() + make_interval(secs => $3)
                     where id=$1",
                )
                .bind(job.id)
                .bind(e.to_string())
                .bind(backoff_secs(job.attempts))
                .execute(&state.db)
                .await?;
            }
        }
    }

    Ok(true)
}

fn backoff_secs(attempts: i32) -> f64 {
    (2f64.powi(attempts.clamp(1, 8))).min(3600.0)
}

fn sha_from(payload: &Value) -> anyhow::Result<(String, Vec<u8>)> {
    let sha_hex = payload
        .get("sha256")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("job payload missing sha256"))?
        .to_string();
    let raw = util::unhex(&sha_hex).ok_or_else(|| anyhow::anyhow!("bad sha256 hex"))?;
    Ok((sha_hex, raw))
}

async fn handle_derive(state: &AppState, payload: &Value) -> anyhow::Result<()> {
    let (sha_hex, sha_bytes) = sha_from(payload)?;
    let original = state
        .storage
        .get_primary(&storage::original_key(&sha_hex))
        .await?;

    for variant in Variant::ALL {
        let derived = image::derive(&original, variant).map_err(|e| anyhow::anyhow!("{e}"))?;
        state
            .storage
            .put_primary(
                &storage::derivative_key(&sha_hex, variant.key()),
                Bytes::from(derived.bytes.clone()),
            )
            .await?;

        sqlx::query(
            "insert into blob_derivatives (blob_sha256, variant, format, byte_size, width, height)
             values ($1, $2, 'webp', $3, $4, $5)
             on conflict (blob_sha256, variant) do update
             set byte_size = excluded.byte_size, width = excluded.width, height = excluded.height",
        )
        .bind(&sha_bytes)
        .bind(variant.key())
        .bind(derived.bytes.len() as i64)
        .bind(derived.width as i32)
        .bind(derived.height as i32)
        .execute(&state.db)
        .await?;
    }

    sqlx::query("update photos set status='ready' where blob_sha256=$1 and status='processing'")
        .bind(&sha_bytes)
        .execute(&state.db)
        .await?;

    Ok(())
}

async fn handle_replicate(state: &AppState, payload: &Value) -> anyhow::Result<()> {
    let (sha_hex, sha_bytes) = sha_from(payload)?;
    let key = storage::original_key(&sha_hex);
    let original = state.storage.get_primary(&key).await?;
    state.storage.replicate(&key, original).await?;

    sqlx::query("update blobs set replication_status='replicated', replicated_at=now() where sha256=$1")
        .bind(&sha_bytes)
        .execute(&state.db)
        .await?;

    Ok(())
}

async fn handle_gc(state: &AppState, payload: &Value) -> anyhow::Result<()> {
    let (sha_hex, sha_bytes) = sha_from(payload)?;

    let ref_count: Option<i32> = sqlx::query_scalar("select ref_count from blobs where sha256=$1")
        .bind(&sha_bytes)
        .fetch_optional(&state.db)
        .await?;

    match ref_count {
        None => return Ok(()),
        Some(0) => {}
        Some(_) => return Ok(()), // re-referenced before GC ran
    }

    for variant in Variant::ALL {
        let _ = state
            .storage
            .delete_primary(&storage::derivative_key(&sha_hex, variant.key()))
            .await;
    }
    let _ = state
        .storage
        .delete_primary(&storage::original_key(&sha_hex))
        .await;
    let _ = state
        .storage
        .delete_replica(&storage::original_key(&sha_hex))
        .await;

    sqlx::query("delete from blobs where sha256=$1 and ref_count=0")
        .bind(&sha_bytes)
        .execute(&state.db)
        .await?;

    Ok(())
}
