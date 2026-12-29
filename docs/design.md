# Design & decision log

Every non-obvious choice, with the reasoning and the alternatives rejected. If
you are about to change one of these, read the rationale first.

## Product shape

- **No social graph.** No follows, no likes/comments in v1. The app is about
  *putting photos in and looking at them*, plus organising and sharing.
- **Invite-only, single-tenant community.** ~20 members, ≤50k photos in year one,
  ≤25 MB uploads. No public signup, no email delivery, no moderation tooling.
- **Boards are collections, not access control** (`Q13 = C`, final answer):
  - A photo has its own `visibility` (`community` | `private`).
  - A photo can be in **zero, one or many boards** (many-to-many).
  - Adding a photo to a board **never changes who can see it**.
  - Boards themselves have no visibility; every member can see every board.
- **Private means strictly owner-only.** Admins get **no bypass** — a `private`
  photo is invisible to admins in the API. ("Admin" powers apply to community
  content only.) This is an *application-layer* policy, not cryptographic: the
  operator can still read the database and the media volume. True
  operator-blind privacy would need client-side encryption (out of scope).

## Deployment & infrastructure

- **k3s on a single VPS**, Postgres on a **separate VPS** (latest Postgres, 18).
  - Single node ⇒ `local-path` StorageClass is fine. RWO is per-*node*, so the
    api and worker can both mount the same `media` PVC.
  - Traefik (k3s bundled) is the ingress; **no cert-manager** — TLS via Traefik's
    built-in ACME (`HelmChartConfig`).
  - Manifests managed with **Kustomize** (`deploy/k3s/base` + `overlays/prod`).
  - Images: **Docker Hub** (username still to be decided; manifests currently say
    `ghcr.io/CHANGE_ME`).
- **Object storage history.** MinIO Community Edition is effectively dead
  (features stripped 2025, repo archived Apr 2026); RustFS is brand new (1.0 GA
  Sep 2026) and aimed at AI data centres. Conclusion: **don't self-host an object
  store** for 20 users. Use the S3 *protocol* via the AWS SDK S3 client, point it
  at Cloudflare R2.
- **Storage model = disk-first + async replication to R2.**
  - Reads always come from local disk (fast).
  - The worker replicates **originals only** to R2; derivatives are rebuildable.
  - R2 is **backup/DR**, not a read replica.
  - Upgrading to "public share links served from R2" is a config change later.
- **Backups.** Nightly `pg_dump | gzip` → R2 via a CronJob (provider-agnostic, so
  you are not locked into the DB provider's backups). Accepted RPO ≤ 24 h.
  A **restore drill** (fresh Postgres + pull originals + re-derive) is required
  and should run on a schedule — a backup you have never restored is not a backup.

## Data & media

- **IDs:** UUIDv7 generated **in the application**, not `uuidv7()` in Postgres.
  Keeps the schema portable to any Postgres ≥ 13 and any managed provider.
- **Blobs are content-addressed by sha256** (`blobs.sha256`). Uploading the same
  photo twice stores the bytes once; `ref_count` gates deletion. Deleting a photo
  decrements the count and only a `gc_blob` job at zero removes disk + R2 objects.
- **Derivatives:** WebP at **400 / 1280 / 2048** px + the untouched original.
  Built asynchronously by the worker.
- **Input formats: JPEG and PNG only.** HEIC is rejected (iPhone Safari normally
  transcodes on upload, so this is usually invisible). This keeps the pipeline
  **pure JS/native-prebuilt** — `sharp` (libvips with prebuilt binaries, no system
  image libraries to install) handles decode, EXIF orientation, Lanczos3 resize and
  WebP encoding; HEIC/HEIF is still rejected at the API edge.
- **EXIF orientation is applied; metadata is stripped from derivatives.** The
  original is preserved byte-for-byte.
- **Upload path:** `multipart/form-data`, **one file per request**, always through
  the API server (no presigned upload, since storage is local-first). Magic-byte sniffing is
  mandatory (never trust `Content-Type`), plus an 80 MP decompression-bomb cap
  read from the header before any full decode. The response is `202` with
  `status: "processing"`.
- **Serving:** the API streams files. Derivatives are content-addressed and therefore
  **immutable** (`Cache-Control: private, max-age=31536000, immutable`, `ETag`).
  Originals require auth and are sent as attachments.

## Security & auth

- **Invite codes + user-set passwords** (Argon2id). No SMTP anywhere. Password
  resets are admin-driven (a `see admin` action today; a reset-token endpoint is
  the natural next step).
- **Sessions:** opaque 256-bit tokens, stored as sha256, in an `HttpOnly`,
  `SameSite=Lax`, `Secure`-in-prod cookie. Rotated on login; revoked on logout and
  on password change.
- **CSRF:** double-submit. A readable `see_csrf` cookie must match the `X-CSRF`
  header on authenticated, state-changing requests.
- **Login rate limiting:** in-process fixed window (10 failures / 15 min) keyed by
  both client IP and normalized email. **Caveat:** process-local — needs Redis if
  the API is ever scaled beyond one replica.
- **Share links:** read-only, expiring (30 days), revocable. **Community photos
  only** — a private photo cannot be shared even by its owner. Derivatives only,
  **never originals**. URLs are unguessable tokens (`/s/{token}/…`).
- **Uploads/downloads do not leak existence:** unauthorized media returns `404`,
  not `403`.

## API & frontend contract

- Single origin via the ingress: `/api` + `/media` + `/s` → api, everything else
  → web. This keeps session cookies first-party and avoids CORS.
- TanStack Start does SSR; route loaders call the API server-side, the browser
  calls `/api` directly for mutations.
- Types are intended to be generated from the API via **utoipa → OpenAPI →
  `openapi-typescript`**. `utoipa` is already a dependency but the `/api/openapi`
  endpoint is **not wired yet** — see `open-questions.md`.

## Frontend design (from the mockups)

- Photo-forward, low-chrome: near-white/near-black canvas, hairline borders, a
  single coral accent, **no shadows on photos**.
- Feed uses a **justified-rows** layout (mixed aspect ratios, no cropping).
- Mobile-first PWA, including **Web Share Target** so "Share → See" from the
  phone's gallery posts straight into the upload queue.
- Routes: `/`, `/p/:id`, `/upload`, `/boards`, `/boards/:id`, `/share/:token`,
  `/login`, `/invite/:code`, `/admin`. See `frontend.md`.
