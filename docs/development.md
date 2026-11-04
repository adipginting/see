# Development

## Prerequisites

Rust 1.92+, Docker, and `psql` (for poking the database). No system image
libraries are needed — the pipeline is pure Rust.

## Dev Postgres with TLS

The dev database mirrors production's TLS so the same connection mechanics are
exercised.

```bash
./dev/tls/gen.sh                          # creates dev/tls/{ca.crt,server.crt,server.key}
docker compose -f dev/compose.yml up -d   # postgres:18 on 127.0.0.1:5433, ssl=on
```

- `dev/compose.yml` publishes **127.0.0.1:5433** (deliberately *not* 0.0.0.0) so it
  does not collide with the other Postgres already on 5432.
- `gen.sh` makes a throwaway CA + a server cert with `SAN=DNS:localhost,IP:127.0.0.1`,
  then chowns the key to uid 999 **from inside a container** (Postgres refuses a
  group/world-readable key, and this avoids `sudo`).
- Keys are git-ignored under `dev/tls/*.key`.

> Regenerate the certs if you need a new SAN (e.g. to expose the DB to a local
> k3s cluster on `192.168.x.x`).

## Run it

```bash
cp .env.example .env
set -a; . ./.env; set +a

cargo run --bin see -- admin create-user --email you@example.com --handle you
cargo run --bin see -- admin invite            # prints a one-time code

cargo run --bin see -- api                     # http://127.0.0.1:8080
cargo run --bin see -- worker                  # separate terminal
```

`DATABASE_URL` from `.env.example` uses `sslmode=verify-full&sslrootcert=dev/tls/ca.crt`
(relative to the repo root). A plaintext alternative is commented in the file.

## Environment

See `backend.md` → Config. The only required variable is `DATABASE_URL`; R2 is
optional and simply disables replication when unset.

## Tests

```bash
export TEST_DATABASE_URL="postgres://see:see_dev_only@localhost:5433/see?sslmode=verify-full&sslrootcert=$PWD/dev/tls/ca.crt"
cargo test
```

- Without `TEST_DATABASE_URL`, the integration tests **skip** (they print why).
- Unit tests cover crypto (Argon2 round-trip, token uniqueness), the image
  pipeline (WebP output for every variant, format rejection), util, and the
  rate limiter.
- Integration tests hit a real Postgres and drive the actual `axum::Router` with
  `tower::ServiceExt::oneshot`; the worker is drained with `jobs::process_once`.
- They are **serialized** (a `tokio::sync::Mutex`) because the worker drains the
  shared job queue globally, and they use randomly-seeded image bytes so content
  hashes never collide across runs. Cleanup is explicit and by sha.
- The tests use the database as-is (no schema isolation); point them at a
  throwaway database if that matters to you.

## Database / migrations

- `sqlx::migrate!` embeds `migrations/` at compile time and runs at startup under
  a `pg_advisory_lock`.
- Changing an already-applied migration means resetting the database:
  ```bash
  psql -h 127.0.0.1 -p 5433 -U see -d postgres -c "drop database see;" -c "create database see;"
  ```
  The next `see api` / `cargo test` run re-applies the schema.
- Queries use the **runtime** `sqlx::query_as` API (not the compile-time macros),
  so no live database is needed to `cargo build`.

## Docker

```bash
docker build -t see-api:dev .
docker run --rm --entrypoint id see-api:dev          # uid=10001(see)
docker run --rm see-api:dev --help
```

The image is a multi-stage build (`rust:1.92-bookworm` → `debian:bookworm-slim`),
166 MB, running as uid 10001 to match the k8s `securityContext`. It ships
`ca-certificates` for Postgres/R2 TLS. BuildKit cache mounts are used for the
cargo registry and `target/`, so the first build is slow (~7 min) and later ones
are fast.

## TLS lesson worth remembering (`verify-full`)

We proved the behaviour locally:

| Case | Result |
|---|---|
| `verify-full` + `sslrootcert=ca.crt` | works |
| `verify-full` without the CA | fails (`root certificate file … does not exist`) |
| `require` without the CA | "works" — encrypted, **unverified** (the trap) |
| hostname mismatch vs cert SAN | fails (`hostname mismatch`) |

In dev the CA is self-signed, so `sslrootcert` is required; in production the DB
VPS uses Let's Encrypt, so a plain `sslmode=verify-full` suffices.

## Handy commands

```bash
# inspect the queue and blobs
psql "$DATABASE_URL" -c "select kind, status, attempts from jobs order by id desc limit 10;"
psql "$DATABASE_URL" -c "select variant, width, height from blob_derivatives;"

# tail the worker's structured log
RUST_LOG=info cargo run --bin see -- worker
```
