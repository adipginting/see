use std::sync::Arc;

use anyhow::Context;
use clap::{Parser, Subcommand};
use see::config::Config;
use see::state::AppState;
use see::storage::Storage;
use see::{auth, db, ids, init_tracing, routes};

#[derive(Parser)]
#[command(name = "see", about = "See photo sharing backend")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the HTTP API.
    Api,
    /// Run the background job worker.
    Worker,
    /// Administrative tasks (bootstrap the first user, mint invites).
    Admin {
        #[command(subcommand)]
        cmd: AdminCommand,
    },
}

#[derive(Subcommand)]
enum AdminCommand {
    /// Create a user directly (use for the very first admin).
    CreateUser {
        #[arg(long)]
        email: String,
        #[arg(long)]
        handle: String,
        #[arg(long, default_value = "")]
        display_name: String,
        /// Generated and printed if omitted.
        #[arg(long)]
        password: Option<String>,
        #[arg(long, default_value = "admin")]
        role: String,
    },
    /// Mint an invite code (printed once).
    Invite,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing();
    match Cli::parse().command {
        Command::Api => run_api().await,
        Command::Worker => run_worker().await,
        Command::Admin { cmd } => run_admin(cmd).await,
    }
}

fn build_state(config: Config, pool: sqlx::PgPool) -> anyhow::Result<AppState> {
    let storage = Storage::new(&config.media_root, config.r2.as_ref())?;
    Ok(AppState {
        db: pool,
        config: Arc::new(config),
        storage: Arc::new(storage),
    })
}

async fn run_api() -> anyhow::Result<()> {
    let config = Config::from_env()?;
    let pool = db::connect(&config.database_url).await?;
    db::migrate(&pool).await?;

    let bind = config.bind;
    let state = build_state(config, pool)?;
    tracing::info!(replica = state.storage.replica_enabled(), "storage configured");

    let app = routes::router(state);
    let listener = tokio::net::TcpListener::bind(bind).await?;
    tracing::info!(addr = %bind, "api listening");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn run_worker() -> anyhow::Result<()> {
    let config = Config::from_env()?;
    let pool = db::connect(&config.database_url).await?;
    db::migrate(&pool).await?;

    let state = build_state(config, pool)?;
    tracing::info!(replica = state.storage.replica_enabled(), "worker started");

    // Poll the durable queue. Crash-safe: a job left `running` by a killed worker
    // is re-queued by the stale-lock sweep (see jobs::process_once callers).
    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                tracing::info!("worker shutting down");
                break;
            }
            _ = tokio::time::sleep(std::time::Duration::from_millis(500)) => {
                match see::jobs::process_once(&state).await {
                    Ok(_) => {}
                    Err(e) => tracing::error!(error = %e, "worker loop error"),
                }
            }
        }
    }
    Ok(())
}

async fn run_admin(cmd: AdminCommand) -> anyhow::Result<()> {
    let config = Config::from_env()?;
    let pool = db::connect(&config.database_url).await?;
    db::migrate(&pool).await?;

    match cmd {
        AdminCommand::CreateUser {
            email,
            handle,
            display_name,
            password,
            role,
        } => {
            if role != "admin" && role != "member" {
                anyhow::bail!("role must be 'admin' or 'member'");
            }
            let email = email.trim().to_lowercase();
            let handle = handle.trim().to_lowercase();
            let display_name = if display_name.trim().is_empty() {
                handle.clone()
            } else {
                display_name.trim().to_string()
            };

            let (password, generated) = match password {
                Some(p) => (p, false),
                None => (auth::new_token(), true),
            };

            sqlx::query(
                "insert into users (id, email, handle, display_name, password_hash, role)
                 values ($1, $2, $3, $4, $5, $6)",
            )
            .bind(ids::new_id())
            .bind(&email)
            .bind(&handle)
            .bind(&display_name)
            .bind(auth::hash_password(&password)?)
            .bind(&role)
            .execute(&pool)
            .await
            .context("inserting user (email/handle may already exist)")?;

            println!("created {role}: {email} (@{handle})");
            if generated {
                println!("generated password: {password}");
            }
        }
        AdminCommand::Invite => {
            let admin_id: uuid::Uuid = sqlx::query_scalar(
                "select id from users where role = 'admin' and disabled_at is null
                 order by created_at limit 1",
            )
            .fetch_one(&pool)
            .await
            .context("no admin user yet; run `see admin create-user` first")?;

            let code = auth::new_token();
            let expires_at: chrono::DateTime<chrono::Utc> = sqlx::query_scalar(
                "insert into invites (id, code_hash, created_by, expires_at)
                 values ($1, $2, $3, now() + make_interval(hours => $4))
                 returning expires_at",
            )
            .bind(ids::new_id())
            .bind(auth::token_hash(&code))
            .bind(admin_id)
            .bind(config.invite_ttl_hours as i32)
            .fetch_one(&pool)
            .await?;

            println!("invite code: {code}");
            println!("expires at:  {expires_at}");
        }
    }

    Ok(())
}
