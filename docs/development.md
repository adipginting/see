# Development

## Prerequisites

Node.js 22+, pnpm, Docker, and `psql` (for poking the database). Image work
uses `sharp`, which ships prebuilt libvips binaries — no system image libraries
to install.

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
pnpm install
cp .env.example .env
set -a; . ./.env; set +a

pnpm dev admin create-user --email you@example.com --handle you
pnpm dev admin invite            # prints a one-time code

pnpm dev api                     # http://127.0.0.1:8080
pnpm dev worker                  # separate terminal
```

After `pnpm build`, `node dist/src/bin/see.js <cmd>` runs the compiled build.

`DATABASE_URL` from `.env.example` uses `sslmode=verify-full&sslrootcert=dev/tls/ca.crt`
(relative to the repo root). A plaintext alternative is commented in the file.

## Environment

See `backend.md` → Config. The only required variable is `DATABASE_URL`; R2 is
optional and simply disables replication when unset.

## Tests

```bash
export TEST_DATABASE_URL="postgres://see:see_dev_only@localhost:5433/see?sslmode=verify-full&sslrootcert=$PWD/dev/tls/ca.crt"
pnpm test
```

- Without `TEST_DATABASE_URL`, the integration tests **skip**.
- Unit tests cover crypto (Argon2 round-trip, token uniqueness), the image
  pipeline (WebP output for every variant, EXIF orientation, downscaling, format
  rejection), util, the rate limiter, storage keys and job backoff.
- Integration tests hit a real Postgres and drive the real Nest app over
  `fetch` (it listens on an ephemeral port); the worker is drained with
  `jobs.processOnce`.
- They are **serialized** (a promise-chain mutex) because the worker drains the
  shared job queue globally, and they use randomly-seeded image bytes so content
  hashes never collide across runs. Cleanup is explicit and by sha.
- The tests use the database as-is (no schema isolation); point them at a
  throwaway database if that matters to you.

## Database / migrations

- `migrations/*.sql` are applied at startup (api, worker and `admin`) by
  `src/database/db.ts` under a `pg_advisory_lock`; applied files are recorded in
  `schema_migrations`. New migrations are just new numbered files.
- Changing an already-applied migration means resetting the database:
  ```bash
  psql -h 127.0.0.1 -p 5433 -U see -d postgres -c "drop database see;" -c "create database see;"
  ```
  The next `see api` / `pnpm test` run re-applies the schema.

## Docker

```bash
docker build -t see-api:dev .
docker run --rm --entrypoint id see-api:dev          # uid=10001(see)
docker run --rm see-api:dev --help
```

The image is a multi-stage build (`node:22-bookworm-slim` for build and runtime),
running as uid 10001 to match the k8s `securityContext`. It ships
`ca-certificates` for Postgres/R2 TLS and the `migrations/` directory.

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
LOG_LEVEL=info pnpm dev worker
```
