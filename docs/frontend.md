# Frontend plan

**Not built yet.** The design exists as Penpot mockups (page **"See — Photo
Sharing"**) and as decisions agreed during design.

## Stack

- **TanStack Start** (React) — file-based routes, SSR, server functions.
- **TanStack Query** for client cache + mutations. Rule: **loaders** for
  route-critical SSR data, **Query** for interactive/revalidating data. Do not run
  two loading systems naively on the same data.
- **Tailwind** for styling; **Radix primitives** (shadcn-style, copied in) for
  dialogs/menus/popovers — needed for the lightbox, share modal, upload drawer.
- **Zod** for form validation.
- Types from the API via **`openapi-typescript` + `openapi-fetch`** — *requires
  wiring utoipa's OpenAPI endpoint first* (see `open-questions.md`).

## Routes

| Route | Purpose | Refreshed by |
|---|---|---|
| `/login` | email + password | `/api/auth/login` |
| `/invite/:code` | accept invite, set password | `/api/auth/accept-invite` |
| `/` | feed = community + your private | `GET /api/photos` |
| `/upload` | global drop/paste + queue, per-file progress | `POST /api/photos` (one file each) |
| `/boards` | all boards | `GET /api/boards` |
| `/boards/:id` | board grid | `GET /api/boards/:id` |
| `/p/:id` | photo detail / lightbox (deep-linkable) | `GET /api/photos/:id` |
| `/share/:token` | public read-only view | `GET /api/share/:token` |
| `/admin` | invites, users, replication backlog, failed jobs | `POST /api/admin/invites`, … |
| `/settings` | display name, handle, password | `PATCH /api/me`, `POST /api/me/password` |

## Design language

Light-first with auto-dark; low-chrome so photos dominate.

- Canvas `#FAFAF9`, surface `#FFFFFF`, hairline borders `#E7E5E4`.
- Ink `#1C1917` / `#57534E` / `#A8A29E`.
- Single accent (coral) `#E2603C`; primary buttons near-black `#1C1917`.
- **No drop shadows on photos.** Subtle radii (8–16 px). Typeface: **Inter**.
- Feed layout: **justified rows** preserving aspect ratios (planned
  `react-photo-album`); avoid naive masonry layout shift.
- Uploads: global drag/paste opens a queue overlay; upload state must live in
  **client state, not route state**, so navigation doesn't cancel uploads.
- Photo detail is a **lightbox overlay** with real URLs (`/p/:id` renders the grid
  + overlay), keyboard nav (←/→/Esc, `f`), swipe on mobile, neighbour preloading.

## Mockups (Penpot)

Page **"See — Photo Sharing"**:

1. `01 · Feed — Desktop` — justified rows, filter chips, sort segmented control,
   hover state with Save, "Private" badge.
2. `02 · Photo Detail — Desktop` — lightbox over dimmed feed: image, prev/next,
   uploader, caption, EXIF details, board, Download/Copy link/Delete, share URL.
3. `03 · Upload — Desktop` — drop zone, default board/visibility, queue with
   states: ready / uploading % / processing / rejected `.tif` / queued.
4. `04 · Feed — Mobile` — status bar, 2-col masonry, bottom tab bar + upload FAB.
5. `05a · Share Sheet — Mobile` — OS share sheet with **See** as a target.
6. `05b · Share Target — Mobile` — in-app "Add to See": preview, caption, board,
   visibility, primary action.
7. `05c · Added — Mobile` — toast confirmation + new photo "Processing".

Placeholders are procedural gradients (image import couldn't reach the local
filesystem — the Penpot MCP runs remotely).

## PWA / share target (high value)

Register the app as a **Web Share Target** so "Share → See" from the phone's
gallery posts straight into the upload queue (manifest entry + a POST handler
route). Requires HTTPS. Android/Chrome support is solid; iOS is partial but still
works via the file picker.

## Notes surfaced during design

- Captions matter — both the detail view and the share-target sheet look empty
  without one.
- The share-target sheet needs board/visibility defaults, i.e. per-upload state —
  it is not just a settings row.
- `visibility` is per **photo** (Q13 = C), so the upload UI sets it explicitly and
  board is optional; the share-target sheet shows both.

## First steps when picked up

1. `pnpm create @tanstack/start` (or `bun`), add Tailwind.
2. Wire the OpenAPI client (needs the utoipa endpoint).
3. Auth: `/login` + `/invite/:code`, and a root loader calling `/api/me`.
4. Feed (`/`) with justified rows; photo detail lightbox (`/p/:id`).
5. Upload (`/upload`) + global drag/paste; then boards; then share view; then
   admin; then the PWA/share-target manifest.
