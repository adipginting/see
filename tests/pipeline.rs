//! Integration tests against a real Postgres.
//!
//! Set `TEST_DATABASE_URL` (unset => tests skip). They share one database, so:
//!   * a mutex serializes them (the worker's `process_once` drains jobs
//!     globally, so two tests running at once would steal each other's work);
//!   * each test uses randomly-seeded image bytes, so content hashes never
//!     collide between runs and leftovers can't wedge a later run.

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use bytes::Bytes;
use see::config::Config;
use see::models::User;
use see::state::AppState;
use see::storage::Storage;
use see::{auth, db, ids, jobs, routes, util};
use sqlx::postgres::{PgPool, PgPoolOptions};
use tokio::sync::{Mutex, MutexGuard};
use tower::ServiceExt;
use uuid::Uuid;

static DB_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

async fn serial() -> MutexGuard<'static, ()> {
    DB_LOCK.get_or_init(|| Mutex::new(())).lock().await
}

fn random_seed() -> u64 {
    Uuid::new_v4().as_u128() as u64
}

fn sample_png(seed: u64) -> Vec<u8> {
    // Bound the seed so the products below cannot overflow u32 in debug builds.
    let s = (seed % 65521) as u32;
    let img = image::RgbImage::from_fn(800, 600, |x, y| {
        image::Rgb([
            ((x + s * 37) % 256) as u8,
            ((y + s * 91) % 256) as u8,
            ((128 + (s >> 8) % 128) % 256) as u8,
        ])
    });
    let mut out = Vec::new();
    image::DynamicImage::ImageRgb8(img)
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
        .unwrap();
    out
}

async fn setup() -> Option<(PgPool, AppState, PathBuf)> {
    let url = std::env::var("TEST_DATABASE_URL").ok()?;
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .connect(&url)
        .await
        .unwrap();
    db::migrate(&pool).await.unwrap();

    let media_dir = std::env::temp_dir().join(format!("see-test-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&media_dir).unwrap();

    let config = Config {
        bind: "127.0.0.1:0".parse().unwrap(),
        database_url: url,
        media_root: media_dir.to_string_lossy().into_owned(),
        public_base_url: "http://localhost".to_string(),
        web_origin: "http://localhost".to_string(),
        cookie_secure: false,
        session_ttl_days: 30,
        invite_ttl_hours: 168,
        r2: None,
    };
    let state = AppState {
        db: pool.clone(),
        config: Arc::new(config),
        storage: Arc::new(Storage::new(&media_dir.to_string_lossy(), None).unwrap()),
    };
    Some((pool, state, media_dir))
}

async fn make_user(pool: &PgPool, prefix: &str) -> (Uuid, User) {
    let id = ids::new_id();
    let handle = format!("{prefix}{}", &Uuid::new_v4().to_string()[..8]);
    let email = format!("{handle}@test.local");
    sqlx::query(
        "insert into users (id, email, handle, display_name, password_hash, role)
         values ($1, $2, $3, 'Tester', 'x', 'member')",
    )
    .bind(id)
    .bind(&email)
    .bind(&handle)
    .execute(pool)
    .await
    .unwrap();
    let user = User {
        id,
        email,
        handle,
        display_name: "Tester".to_string(),
        password_hash: "x".to_string(),
        role: "member".to_string(),
        created_at: chrono::Utc::now(),
    };
    (id, user)
}

async fn make_session(pool: &PgPool, user_id: Uuid) -> String {
    let token = auth::new_token();
    sqlx::query(
        "insert into sessions (id, user_id, token_hash, expires_at)
         values ($1, $2, $3, now() + interval '1 day')",
    )
    .bind(ids::new_id())
    .bind(user_id)
    .bind(auth::token_hash(&token))
    .execute(pool)
    .await
    .unwrap();
    token
}

async fn drain(state: &AppState) {
    for _ in 0..50 {
        if !jobs::process_once(state).await.unwrap() {
            break;
        }
    }
}

async fn cleanup(pool: &PgPool, user_id: Uuid, shas: &[Vec<u8>], media_dir: &Path) {
    sqlx::query("delete from share_links where created_by = $1")
        .bind(user_id)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("delete from boards where owner_id = $1")
        .bind(user_id)
        .execute(pool)
        .await
        .unwrap();
    for sha in shas {
        let hex = util::hex(sha);
        sqlx::query("delete from jobs where payload->>'sha256' = $1")
            .bind(&hex)
            .execute(pool)
            .await
            .unwrap();
    }
    sqlx::query("delete from photos where owner_id = $1")
        .bind(user_id)
        .execute(pool)
        .await
        .unwrap();
    for sha in shas {
        sqlx::query("delete from blobs where sha256 = $1")
            .bind(sha)
            .execute(pool)
            .await
            .unwrap();
    }
    sqlx::query("delete from users where id = $1")
        .bind(user_id)
        .execute(pool)
        .await
        .unwrap();
    let _ = std::fs::remove_dir_all(media_dir);
}

#[tokio::test]
async fn ingest_derive_serve() {
    let _guard = serial().await;
    let Some((pool, state, media_dir)) = setup().await else {
        eprintln!("skipping: TEST_DATABASE_URL not set");
        return;
    };

    let (user_id, owner) = make_user(&pool, "i").await;

    let raw = sample_png(random_seed());
    let sha_bytes = util::sha256(&raw);
    let sha_hex = util::hex(&sha_bytes);

    let dto = routes::photos::ingest(&state, &owner, "test.png", "community", Bytes::from(raw))
        .await
        .expect("ingest");
    assert_eq!(dto.status, "processing");

    drain(&state).await;

    let status: String = sqlx::query_scalar("select status from photos where id = $1")
        .bind(dto.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(status, "ready");

    let variants: i64 =
        sqlx::query_scalar("select count(*) from blob_derivatives where blob_sha256 = $1")
            .bind(&sha_bytes)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(variants, 3);

    for variant in ["thumb", "medium", "large"] {
        assert!(
            state
                .storage
                .exists_primary(&see::storage::derivative_key(&sha_hex, variant))
                .await,
            "{variant} missing"
        );
    }
    assert!(
        state
            .storage
            .exists_primary(&see::storage::original_key(&sha_hex))
            .await
    );

    // media: 401 without a session, 200 with one
    let token = make_session(&pool, user_id).await;
    let app = routes::router(state.clone());
    let aa = &sha_hex[..2];
    let uri = format!("/media/{aa}/{sha_hex}/thumb.webp");

    let res = app
        .clone()
        .oneshot(Request::builder().uri(&uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

    let res = app
        .oneshot(
            Request::builder()
                .uri(&uri)
                .header(header::COOKIE, format!("see_session={token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers().get(header::CONTENT_TYPE).unwrap(), "image/webp");

    cleanup(&pool, user_id, &[sha_bytes], &media_dir).await;
}

#[tokio::test]
async fn board_create_add_and_list() {
    let _guard = serial().await;
    let Some((pool, state, media_dir)) = setup().await else {
        eprintln!("skipping: TEST_DATABASE_URL not set");
        return;
    };

    let (user_id, owner) = make_user(&pool, "b").await;
    let token = make_session(&pool, user_id).await;
    let csrf = "csrf";
    let cookie = format!("see_session={token}; see_csrf={csrf}");
    let app = routes::router(state.clone());

    // create a board
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/boards")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, &cookie)
                .header("x-csrf", csrf)
                .body(Body::from(
                    serde_json::to_vec(&serde_json::json!({"name": "Test board"})).unwrap(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
    let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let board: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let board_id = Uuid::parse_str(board["id"].as_str().unwrap()).unwrap();

    // ingest + add
    let raw = sample_png(random_seed());
    let sha_bytes = util::sha256(&raw);
    let dto = routes::photos::ingest(&state, &owner, "board.png", "community", Bytes::from(raw))
        .await
        .unwrap();

    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/api/boards/{board_id}/photos"))
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, &cookie)
                .header("x-csrf", csrf)
                .body(Body::from(
                    serde_json::to_vec(&serde_json::json!({"photo_id": dto.id})).unwrap(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NO_CONTENT);

    // detail
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/boards/{board_id}"))
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let detail: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(detail["photos"].as_array().unwrap().len(), 1);

    // list
    let res = app
        .oneshot(
            Request::builder()
                .uri("/api/boards")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let list: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let found = list
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["id"] == board_id.to_string())
        .expect("board in list");
    assert_eq!(found["photo_count"], 1);

    cleanup(&pool, user_id, &[sha_bytes], &media_dir).await;
}

#[tokio::test]
async fn share_link_is_token_scoped_and_revocable() {
    let _guard = serial().await;
    let Some((pool, state, media_dir)) = setup().await else {
        eprintln!("skipping: TEST_DATABASE_URL not set");
        return;
    };

    let (user_id, owner) = make_user(&pool, "s").await;
    let session = make_session(&pool, user_id).await;
    let csrf = "csrf";
    let cookie = format!("see_session={session}; see_csrf={csrf}");
    let app = routes::router(state.clone());

    let raw = sample_png(random_seed());
    let sha_bytes = util::sha256(&raw);
    let sha_hex = util::hex(&sha_bytes);
    let photo = routes::photos::ingest(&state, &owner, "share.png", "community", Bytes::from(raw))
        .await
        .unwrap();
    drain(&state).await;

    // create the share link
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/share-links")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, &cookie)
                .header("x-csrf", csrf)
                .body(Body::from(
                    serde_json::to_vec(&serde_json::json!({"scope": "photo", "id": photo.id}))
                        .unwrap(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::CREATED);
    let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let link: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let token = link["token"].as_str().unwrap().to_string();

    // public view, no session
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/share/{token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let view: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(view["scope"], "photo");
    assert!(view["photo"]["urls"]["thumb"]
        .as_str()
        .unwrap()
        .starts_with(&format!("/s/{token}")));

    // token-scoped derivative
    let aa = &sha_hex[..2];
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/s/{token}/{aa}/{sha_hex}/thumb.webp"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers().get(header::CONTENT_TYPE).unwrap(), "image/webp");

    // private photos are not shareable, even by their owner
    let raw_p = sample_png(random_seed());
    let sha_p = util::sha256(&raw_p);
    let private = routes::photos::ingest(&state, &owner, "private.png", "private", Bytes::from(raw_p))
        .await
        .unwrap();
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/share-links")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::COOKIE, &cookie)
                .header("x-csrf", csrf)
                .body(Body::from(
                    serde_json::to_vec(&serde_json::json!({"scope": "photo", "id": private.id}))
                        .unwrap(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    // revocation kills the link
    sqlx::query("update share_links set revoked_at = now() where token_hash = $1")
        .bind(auth::token_hash(&token))
        .execute(&pool)
        .await
        .unwrap();
    let res = app
        .oneshot(
            Request::builder()
                .uri(format!("/api/share/{token}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::NOT_FOUND);

    cleanup(&pool, user_id, &[sha_bytes, sha_p], &media_dir).await;
}
