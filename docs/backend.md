# Backend

TypeScript (Node.js 22, ESM), **one package**, **one bin** (`see`) with three
subcommands. NestJS on the Express adapter does the HTTP layer, `pg` does the
SQL, and `sharp` (libvips) does the image pipeline.

```
src/bin/see.ts            CLI: `see api` | `see worker` | `see admin create-user|invite`
src/cli.ts                subcommands + admin bootstrap
src/bootstrap.ts          Nest app factory: body limits, request logging
src/app.module.ts         root module; wires feature modules + RFC-7807 filter
src/config.ts             env-based Config; cookie_secure derived from PUBLIC_BASE_URL
src/config.module.ts      global CoreModule: Config, pg Pool, Storage
src/database/db.ts        pg Pool connect + migrations under a pg_advisory_lock
src/log.ts                pino JSON logging
src/ids.ts                UUIDv7 generation
src/util.ts               hex / unhex / sha256
src/auth.ts               Argon2id hashing, opaque tokens, token hashing
src/ratelimit.ts          in-process fixed-window login limiter
src/image.ts              sniff -> dimensions (bomb guard) -> orient -> resize -> WebP
src/storage.ts            local filesystem primary + optional S3 (R2) replica
src/jobs.ts               durable queue + worker handlers (derive/replicate/gc_blob)
src/common/               types/DTOs, guards (session, CSRF, admin), problem filter, body validation
src/health/               /healthz, /readyz
src/auth/                 auth.controller (login/logout/accept-invite), me.controller
src/users/                /api/users/{id}
src/admin/                /api/admin/invites
src/photos/               photos.controller + photos.service (ingest, feed, detail, delete)
src/media/                /media/{aa}/{sha}[/{file}]
src/boards/               boards.controller + boards.service
src/share/                share.controller + share.service
migrations/0001_init.sql  schema (unchanged from the original version)
tests/unit/               crypto, image pipeline, rate limiter, keys, backoff
tests/integration/        4 tests against real Postgres (real Nest app)
```

## Data model (`migrations/0001_init.sql`)

| Table | Notes |
|---|---|
| `users` | `email`/`handle` are `text` with **unique indexes on `lower(...)`** (no `citext`). `role` = member \| admin. |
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
Applied migrations are tracked in `schema_migrations` (created by the app).

## Storage keys (content-addressed)

```
blobs/{aa}/{sha256}/original          # untouched upload; replicated to R2
blobs/{aa}/{sha256}/{thumb|medium|large}.webp
```

`aa` is the first two hex chars of the sha (directory fan-out). Keys are derived
in `src/storage.ts` (`originalKey` / `derivativeKey`).

## HTTP + media

- Controllers are thin; SQL lives in the feature services. Every error (HTTP
  exceptions, Zod validation failures, Multer size limits, unknown errors) is
  rendered by the global `ProblemFilter` as RFC-7807
  `application/problem+json`; 500s log an incident id and never leak details.
- Auth: `SessionGuard` resolves the `see_session` cookie (token hash lookup in
  `sessions`), or 401. `@CurrentUser()` injects the row. `CsrfGuard` enforces
  `X-CSRF == see_csrf` on state-changing authenticated routes. `AdminGuard`
  checks role.
- Validation: each controller parses its JSON body with Zod (`parseBody` in
  `common/body.ts`); invalid bodies are 400. Path params that must be UUIDs are
  checked with `isUuid` and 404 otherwise.
- Uploads: `POST /api/photos` is `multipart/form-data` parsed by Multer
  (memory storage, 26 MB cap — 25 MB + overhead). JSON bodies are capped at 1 MB.
- Media (`media/`) authorises per blob: `community` ⇒ any member, `private` ⇒
  owner only; otherwise `404`. Share media (`share/`) validates the token and
  serves **derivatives only**, with a short `Cache-Control: private, max-age=300`
  (because tokens are revocable).

## Jobs / worker (`src/jobs.ts`)

Three job kinds, payload `{"sha256": "<hex>"}`:

| Kind | Does |
|---|---|
| `derive` | reads the original, builds the 3 WebP variants, upserts `blob_derivatives`, flips referenced photos to `ready` |
| `replicate` | uploads the original to R2, sets `replication_status = replicated` (only enqueued when `R2_*` is configured) |
| `gc_blob` | when `ref_count == 0`, deletes derivative + original objects from disk and R2, then the blob row |

- **Claim then process:** `processOnce` claims one job with
  `SELECT … FOR UPDATE SKIP LOCKED` inside a short statement, then does the slow
  work **outside** any transaction. Failures retry with capped exponential backoff
  until `max_attempts`.
- **Stale-lock reaper:** jobs stuck in `running` for > 5 minutes are requeued — a
  worker killed mid-job must not wedge the queue forever.
- `enqueueOnce` dedupes per `(kind, sha)` so two uploads of identical bytes do
  not derive twice.
- `see worker` polls every 500 ms.

## Image pipeline (`src/image.ts`)

`sniffFormat` (magic bytes, JPEG/PNG only) → `dimensions` (`sharp.metadata`, the
80 MP cap is checked before decode) → `derive` (`sharp`: `.rotate()` applies EXIF
orientation → Lanczos3 `resize` fit-inside to the variant's max edge → lossless
`webp`). Re-encoding drops all metadata; the original stays byte-for-byte.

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
| `LOG_LEVEL` | `info` | pino level |

## Tests

`pnpm test` (with `TEST_DATABASE_URL` set for the integration half) — see
`development.md`. 10 unit + 4 integration (`ingest_derive_serve`,
`board_create_add_and_list`, `share_link_is_token_scoped_and_revocable`,
`login, CSRF, profile and password change`). Integration tests are **serialized**
by a promise-chain mutex because the worker drains the shared queue globally,
and use randomly-seeded image bytes so hashes never collide between runs.
