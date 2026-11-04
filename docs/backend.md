# Backend

Rust 2024, one crate, **one binary** (`see`) with three subcommands. No system
image libraries — the whole pipeline is pure Rust.

```
src/bin/see.rs        CLI: `see api` | `see worker` | `see admin create-user|invite`
src/lib.rs            tracing init + module list
src/config.rs         env-based Config; cookie_secure derived from PUBLIC_BASE_URL
src/db.rs             PgPool connect + migrations under a pg_advisory_lock
src/error.rs          AppError -> RFC-7807 application/problem+json (+ Retry-After)
src/ids.rs            UUIDv7 generation
src/util.rs           hex / unhex / sha256
src/auth.rs           Argon2id hashing, opaque tokens, token hashing
src/session.rs        session + CSRF cookies, `AuthUser` extractor
src/ratelimit.rs      in-process fixed-window login limiter
src/image.rs          sniff -> dimensions (bomb guard) -> orient -> resize -> WebP
src/storage.rs        object_store LocalFileSystem primary + optional AmazonS3 replica
src/jobs.rs           durable queue + worker handlers (derive/replicate/gc_blob)
src/state.rs          AppState { db, config, storage }
src/models.rs         User, PhotoRow/PhotoDto, BoardDto, Actor, request/response DTOs
src/routes/*.rs       health, auth, users, admin, photos, media, boards, share
migrations/0001_init.sql
tests/pipeline.rs     3 integration tests (real Postgres)
```

## Data model (`migrations/0001_init.sql`)

| Table | Notes |
|---|---|
| `users` | `email`/`handle` are `text` with **unique indexes on `lower(...)`** (no `citext`, so sqlx maps them without a custom type). `role` = member \| admin. |
| `sessions` | `token_hash bytea` (sha256), `expires_at`. Revocable. |
| `invites` | `code_hash`, `expires_at`, `consumed_at/by`. Codes shown once. |
| `password_resets` | schema present; no endpoint yet |
| `blobs` | PK `sha256 bytea`; `ref_count`; `replication_status` (pending/replicated/failed) |
| `blob_derivatives` | PK `(blob_sha256, variant)`; `variant` = thumb/medium/large; `format = webp` |
| `boards` | `owner_id`, name, description, soft-delete. **No visibility column** (boards don't gate). |
| `photos` | `owner_id`, `blob_sha256`, `visibility` (community/private), `status` (processing/ready/failed), `caption`, `alt`, soft-delete |
| `board_photos` | many-to-many join, `added_by`, `position` |
| `jobs` | durable queue: `kind`, `payload jsonb`, `status`, `attempts`, `run_after`, `locked_at/by` |
| `share_links` | `token_hash`, `scope` (photo/board), `expires_at`, `revoked_at`, `view_count` |

The schema is portable to any Postgres ≥ 13 (app-generated UUIDs, no extensions).

## Storage keys (content-addressed)

```
blobs/{aa}/{sha256}/original          # untouched upload; replicated to R2
blobs/{aa}/{sha256}/{thumb|medium|large}.webp
```

`aa` is the first two hex chars of the sha (directory fan-out). Keys are derived
in `storage.rs::original_key` / `derivative_key`.

## HTTP + media

- `src/routes/mod.rs` wires everything. Request body is capped at 26 MB
  (`tower_http::limit`) before parsing.
- Auth is the `AuthUser` extractor (`session.rs`): reads the `see_session` cookie,
  looks up the session by token hash, returns the user or 401.
- CSRF is `session::check_csrf(&headers, &jar)` in every state-changing handler
  that requires a session.
- Media (`media.rs`) authorises per blob: `community` ⇒ any member, `private` ⇒
  owner only; otherwise `404`. Share media (`share.rs`) validates the token and
  serves **derivatives only**, with a short `Cache-Control: private, max-age=300`
  (because tokens are revocable).

## Jobs / worker (`src/jobs.rs`)

Three job kinds, payload `{"sha256": "<hex>"}`:

| Kind | Does |
|---|---|
| `derive` | reads the original, builds the 3 WebP variants, upserts `blob_derivatives`, flips referenced photos to `ready` |
| `replicate` | uploads the original to R2, sets `replication_status = replicated` (only enqueued when `R2_*` is configured) |
| `gc_blob` | when `ref_count == 0`, deletes derivative + original objects from disk and R2, then the blob row |

- **Claim then process:** `process_once` claims one job with
  `SELECT … FOR UPDATE SKIP LOCKED` inside a short transaction, then does the slow
  work **outside** any transaction. Failures retry with capped exponential backoff
  until `max_attempts`.
- **Stale-lock reaper:** jobs stuck in `running` for > 5 minutes are requeued — a
  worker killed mid-job must not wedge the queue forever.
- `enqueue_once` dedupes per `(kind, sha)` so two uploads of identical bytes do
  not derive twice.
- `see worker` polls every 500 ms.

## Image pipeline (`src/image.rs`)

`sniff_format` (magic bytes, JPEG/PNG only) → `dimensions` (header-only, enforces
the 80 MP cap) → `derive` (decode → EXIF orientation → Lanczos3 resize to the
variant's max edge → encode WebP). Re-encoding drops all metadata.

## Config (environment)

| Var | Default | Notes |
|---|---|---|
| `DATABASE_URL` | — | required; supports `sslmode=verify-full` |
| `BIND` | `0.0.0.0:8080` | api listen address |
| `MEDIA_ROOT` | `/data/media` | local storage root |
| `PUBLIC_BASE_URL` | `http://localhost:3000` | used for share URLs; `https://` ⇒ `cookie_secure = true` |
| `WEB_ORIGIN` | `http://localhost:3000` | reserved (CORS not needed same-origin) |
| `R2_ENDPOINT` / `R2_BUCKET` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` | — | if all set, replication is enabled |
| `SESSION_TTL_DAYS` | `30` | |
| `INVITE_TTL_HOURS` | `168` | |
| `RUST_LOG` | `info` | |

## Tests

`cargo test` (with `TEST_DATABASE_URL` set) — see `development.md`.
7 unit + 3 integration (`ingest_derive_serve`, `board_create_add_and_list`,
`share_link_is_token_scoped_and_revocable`). Integration tests are **serialized**
by a mutex because the worker drains the shared queue globally, and use
randomly-seeded image bytes so hashes never collide between runs.
