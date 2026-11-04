# HTTP API

All JSON is `application/json`. Errors are RFC-7807 `application/problem+json`
with `{type, title, status, detail?}`; `429` also carries `Retry-After`.

- **Auth** = valid `see_session` cookie required.
- **CSRF** = authenticated state-changing request must send `X-CSRF` equal to the
  readable `see_csrf` cookie.
- **Admin** = the session user's `role` is `admin`.

## Health

| Method | Path | Notes |
|---|---|---|
| `GET` | `/healthz` | liveness, always 200 |
| `GET` | `/readyz` | 200 if the database responds, else 503 |

## Auth & profile

| Method | Path | Auth | CSRF | Body / notes |
|---|---|---|---|---|
| `POST` | `/api/auth/login` | – | – | `{email, password}` → `UserDto`, sets session + csrf cookies. Rate-limited (401 ×10, then 429). |
| `POST` | `/api/auth/logout` | ✔ | ✔ | deletes the session, clears cookies → `204` |
| `POST` | `/api/auth/accept-invite` | – | – | `{code, email, handle, display_name, password}` → `UserDto` + session. Password ≥ 12 chars. |
| `GET` | `/api/me` | ✔ | – | `UserDto` (includes email) |
| `PATCH` | `/api/me` | ✔ | ✔ | `{display_name?, handle?}` → `UserDto`. Handle uniqueness enforced. |
| `POST` | `/api/me/password` | ✔ | ✔ | `{current_password, new_password}` → `204`; revokes all sessions, issues a fresh one |
| `GET` | `/api/users/{id}` | ✔ | – | `Actor {id, handle, display_name}` (no email) |
| `POST` | `/api/admin/invites` | ✔ admin | ✔ | → `{code, expires_at}`; the code is shown **once** |

## Photos

| Method | Path | Auth | CSRF | Notes |
|---|---|---|---|---|
| `GET` | `/api/photos?limit=` | ✔ | – | feed = community photos **plus your own private ones**, newest first (`limit` 1–100, default 60) → `PhotoDto[]` |
| `POST` | `/api/photos` | ✔ | ✔ | `multipart/form-data`: `file` (required), `visibility` (`community`\|`private`, default community) → `202` `PhotoDto`. JPEG/PNG only (else 415). |
| `GET` | `/api/photos/{id}` | ✔ | – | `PhotoDto`; private + not owner → `404` |
| `DELETE` | `/api/photos/{id}` | ✔ | ✔ | owner, or admin **for community photos** → `204`; soft delete + refcount decrement |

`PhotoDto`:

```json
{
  "id": "…", "owner_id": "…",
  "owner": { "id": "…", "handle": "ayu", "display_name": "Ayu" },
  "filename": "IMG_2041.JPG", "caption": null, "alt": null,
  "visibility": "community", "status": "processing",
  "width": 4032, "height": 3024, "created_at": "…",
  "urls": {
    "original": "/media/be/be67…", "thumb": "/media/be/be67…/thumb.webp",
    "medium": "/media/be/be67…/medium.webp", "large": "/media/be/be67…/large.webp"
  }
}
```

`status` is `processing` on upload, `ready` once the worker has derived variants.

## Media

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/media/{aa}/{sha}` | ✔ | original bytes, `Content-Disposition: attachment`, immutable cache |
| `GET` | `/media/{aa}/{sha}/{thumb|medium|large}.webp` | ✔ | derivative, `image/webp`, immutable cache + `ETag` |

Authorization is per blob: `community` ⇒ any member, `private` ⇒ owner only.
Unauthorized → `404`.

## Boards

Boards are collections; adding a photo does not change its visibility.

| Method | Path | Auth | CSRF | Notes |
|---|---|---|---|---|
| `GET` | `/api/boards` | ✔ | – | `BoardDto[]` (newest updated first); `photo_count` counts only photos you may see |
| `POST` | `/api/boards` | ✔ | ✔ | `{name, description?}` → `201 BoardDto`; name 1–80 chars |
| `GET` | `/api/boards/{id}` | ✔ | – | `{board, photos: PhotoDto[]}` (visible photos only) |
| `PATCH` | `/api/boards/{id}` | ✔ owner | ✔ | `{name?, description?}` → `BoardDto` |
| `DELETE` | `/api/boards/{id}` | ✔ owner | ✔ | soft delete → `204`; join rows cascade, **photos survive** |
| `POST` | `/api/boards/{id}/photos` | ✔ owner | ✔ | `{photo_id}` → `204`; idempotent. Photo must be visible to you. |
| `DELETE` | `/api/boards/{id}/photos/{photo_id}` | ✔ owner | ✔ | `204` |

## Share links

Read-only, expiring public links. **Community content only; derivatives only.**

| Method | Path | Auth | CSRF | Notes |
|---|---|---|---|---|
| `POST` | `/api/share-links` | ✔ | ✔ | `{scope: "photo"\|"board", id}` → `201 {token, url, scope, expires_at}`. Private photo → `404`. |
| `GET` | `/api/share/{token}` | – | – | `ShareView {scope, board?, photo?, photos}` with `/s/{token}/…` URLs; bumps `view_count`; expired/revoked → `404` |
| `GET` | `/s/{token}/{aa}/{sha}/{thumb|medium|large}.webp` | – | token-scoped derivative bytes (short cache) |

Originals are never exposed through a share link.

## Cookie reference

| Cookie | HttpOnly | Purpose |
|---|---|---|
| `see_session` | ✔ | opaque session token |
| `see_csrf` | ✗ (readable by the SPA) | echoed in `X-CSRF` |
