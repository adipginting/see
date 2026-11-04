# Open questions & next steps

## Blocking a real deploy

- **Registry:** Docker Hub username (or stay on GHCR). Replace `ghcr.io/CHANGE_ME`
  in `deploy/k3s/base/*.yaml`, `overlays/prod/kustomization.yaml`, and
  `bootstrap/admin-job.yaml`. Then create the pull secret.
- **kubeconfig / target cluster:** local `t14` for the smoke test vs the VPS.
- **Hostname:** replace `see.example.com` in `base/configmap.yaml`,
  `base/ingress.yaml`, `overlays/prod/kustomization.yaml`.
- **Database endpoint + credentials:** DB VPS hostname, and `see-secrets`.
- **`web` image:** the frontend does not exist yet, so the `web` Deployment has no
  image. Deploy api + worker first, or remove `web` from the base until then.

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

## Testing the k3s path (local `t14`)

Decisions already sketched, not executed:

- **Images:** push to Docker Hub (username TBD) or `docker save | k3s ctr images import -`.
- **DB for the in-cluster test:** the dev Postgres is bound to `127.0.0.1:5433`, so
  pods cannot reach it. Options: republish on `0.0.0.0` and add the node IP to the
  cert SAN (keeps `verify-full` honest), run a throwaway Postgres in-cluster, or
  use `sslmode=require` locally (documented as local-only).
- **Ingress locally:** `curl -H 'Host: see.local' http://<node-ip>/…`, HTTP only.
- **`local-path` + uid 10001 + fsGroup:** expect a permission failure writing
  `media`; plan an initContainer `chown`.
- **Scope:** api + worker + DB only; `replicate` is a no-op without R2.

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
