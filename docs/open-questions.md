# Open questions & next steps

## Blocking a real deploy

- **Deployment target:** the k3s manifests were removed; decide how api + worker
  are deployed (compose / systemd / a new orchestrator setup).
- **Registry:** Docker Hub username (or stay on GHCR). Build and push the image
  from the `Dockerfile`.
- **Hostname:** e.g. `see.example.com` for `PUBLIC_BASE_URL` / reverse proxy.
- **Database endpoint + credentials:** DB VPS hostname for `DATABASE_URL`
  (`sslmode=verify-full`).
- **Frontend:** the web app does not exist yet; deploy api + worker first.

## Known gaps in the backend

- **R2 replication is untested.** The `replicate` handler exists and is only
  enqueued when `R2_*` is set, but no real bucket has been exercised. When picked
  up: add a `replicate` test and a restore drill.
- **Password reset** has a table but no endpoint (currently admin-driven via CLI).
- **OpenAPI endpoint is not wired** even though `utoipa` is a dependency. Needed
  before the frontend can generate a typed client.
- **Rate limiting is process-local** — fine for the planned single replica, but
  breaks with >1 API replica (needs Redis). Also, 10 failures / 15 min per *IP*
  means a shared household IP can briefly lock out logins (cleared on success).
- **Likes / comments / search / tags** were explicitly deferred from v1.
- **Admin UI** is not designed; `/admin` is in the route plan only.
- **Profile endpoint** updates display name/handle and password; no avatar yet.

## Frontend

- Entirely unbuilt. See `frontend.md` for the plan, routes and mockups.
- Needs the OpenAPI client step first.

## Deferred / worth revisiting

- Serve **public share links from R2** (presigned) instead of the VPS once they
  get real traffic — the `Storage` layer already supports it.
- Upgrade backups from nightly `pg_dump` to `wal-g`/PITR if losing ≤24 h of
  organisation ever actually hurts.
- **Restore drill** script + schedule (fresh Postgres, pull originals from R2,
  re-derive, spot-check sha256). Mandatory before trusting the backup story.
- A replication-backlog / failed-jobs canary surfaced in `/admin`.
