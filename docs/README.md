# See — photo sharing for a small private community

A small, invite-only photo sharing app: upload photos, organise them into
boards, browse a shared feed, and share read-only links with outsiders.

- **Backend:** Rust — [axum](https://github.com/tokio-rs/axum), sqlx, Postgres, `object_store`.
- **Frontend:** TanStack Start (designed, not built yet).
- **Target:** single-node **k3s** on a VPS; **Postgres on a separate VPS**; originals
  replicated to **Cloudflare R2**.

## Status at handoff

| Area | State |
|---|---|
| Backend API | Feature-complete for v1 (auth, photos, boards, share links, admin) |
| Background worker | Implemented (derive / replicate / gc), release build |
| Tests | 10 passing (7 unit + 3 integration against real Postgres) |
| Docker image | Built & verified locally (`see-api:dev`, 166 MB, uid 10001) |
| k3s manifests | Written, render clean, **not applied** |
| Frontend | Not started — mockups exist (see `frontend.md`) |
| Deploy | Blocked on: registry (Docker Hub username), hostname, DB endpoint |

## Docs

| File | Contents |
|---|---|
| [`design.md`](design.md) | Agreed design and the reasoning — the decision log |
| [`backend.md`](backend.md) | Code layout, data model, jobs, auth, image pipeline |
| [`api.md`](api.md) | HTTP API reference |
| [`deployment.md`](deployment.md) | k3s, DB TLS, R2, secrets, bootstrap |
| [`development.md`](development.md) | Local setup, tests, Docker build |
| [`frontend.md`](frontend.md) | UI plan, routes, design language, mockups |
| [`open-questions.md`](open-questions.md) | Undecided items and next steps |

## Quick start (development)

```bash
# 1. throwaway TLS material for the dev Postgres (once)
./dev/tls/gen.sh

# 2. start the dev Postgres (127.0.0.1:5433, TLS on)
docker compose -f dev/compose.yml up -d

# 3. config
cp .env.example .env          # then `set -a; . ./.env; set +a`

# 4. first user + an invite
cargo run --bin see -- admin create-user --email you@example.com --handle you
cargo run --bin see -- admin invite

# 5. run it
cargo run --bin see -- api     # http://127.0.0.1:8080
cargo run --bin see -- worker  # in another terminal
```

Everything the backend does requires `DATABASE_URL`; see `development.md` for the
full environment and the TLS details.
