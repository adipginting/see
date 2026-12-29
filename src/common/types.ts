// Row shapes and JSON DTOs. All timestamps are serialized as ISO-8601 UTC
// strings (the pg driver returns `Date` objects).

export interface UserRow {
  id: string;
  email: string;
  handle: string;
  display_name: string;
  password_hash: string;
  role: string;
  created_at: Date;
}

export function isAdmin(user: { role: string }): boolean {
  return user.role === 'admin';
}

export interface UserDto {
  id: string;
  email: string;
  handle: string;
  display_name: string;
  role: string;
}

export function userDto(u: UserRow): UserDto {
  return { id: u.id, email: u.email, handle: u.handle, display_name: u.display_name, role: u.role };
}

/** A user as seen by other members (no email). */
export interface Actor {
  id: string;
  handle: string;
  display_name: string;
}

/** Row shape for feed/detail queries (photo joined with its blob and owner). */
export interface PhotoRow {
  id: string;
  owner_id: string;
  blob_sha256: Buffer;
  original_filename: string;
  caption: string | null;
  alt: string | null;
  visibility: string;
  status: string;
  created_at: Date;
  width: number;
  height: number;
  owner_handle: string;
  owner_display_name: string;
}

export interface PhotoUrls {
  original: string;
  thumb: string;
  medium: string;
  large: string;
}

export interface PhotoDto {
  id: string;
  owner_id: string;
  owner: Actor;
  filename: string;
  caption: string | null;
  alt: string | null;
  visibility: string;
  status: string;
  width: number;
  height: number;
  created_at: string;
  urls: PhotoUrls;
}

export function photoDto(row: PhotoRow): PhotoDto {
  const sha = row.blob_sha256.toString('hex');
  const aa = sha.slice(0, 2);
  return {
    id: row.id,
    owner_id: row.owner_id,
    owner: { id: row.owner_id, handle: row.owner_handle, display_name: row.owner_display_name },
    filename: row.original_filename,
    caption: row.caption,
    alt: row.alt,
    visibility: row.visibility,
    status: row.status,
    width: row.width,
    height: row.height,
    created_at: row.created_at.toISOString(),
    urls: {
      original: `/media/${aa}/${sha}`,
      thumb: `/media/${aa}/${sha}/thumb.webp`,
      medium: `/media/${aa}/${sha}/medium.webp`,
      large: `/media/${aa}/${sha}/large.webp`,
    },
  };
}

/**
 * URLs for the public share view: token-scoped, derivatives only. The
 * `original` URL deliberately points at the largest derivative, because
 * originals are never exposed through a share link.
 */
export function photoDtoShared(row: PhotoRow, token: string): PhotoDto {
  const dto = photoDto(row);
  const sha = row.blob_sha256.toString('hex');
  const aa = sha.slice(0, 2);
  const base = `/s/${token}/${aa}/${sha}`;
  return {
    ...dto,
    urls: {
      original: `${base}/large.webp`,
      thumb: `${base}/thumb.webp`,
      medium: `${base}/medium.webp`,
      large: `${base}/large.webp`,
    },
  };
}

export interface BoardDto {
  id: string;
  owner_id: string;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  /** Count of photos in the board the viewer is allowed to see. */
  photo_count: number;
}

export interface BoardRow {
  id: string;
  owner_id: string;
  name: string;
  description: string | null;
  created_at: Date;
  updated_at: Date;
  photo_count: string | number;
}

export function boardDto(row: BoardRow): BoardDto {
  return {
    id: row.id,
    owner_id: row.owner_id,
    name: row.name,
    description: row.description,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    photo_count: Number(row.photo_count),
  };
}

export interface BoardDetail {
  board: BoardDto;
  photos: PhotoDto[];
}

export interface SharedBoardInfo {
  id: string;
  name: string;
  description: string | null;
}

/** Public payload for `/api/share/{token}`. Derivatives only; never originals. */
export interface ShareView {
  scope: string;
  board: SharedBoardInfo | null;
  photo: PhotoDto | null;
  photos: PhotoDto[];
}

export interface ShareLinkResponse {
  /** Returned exactly once; only its sha256 is stored. */
  token: string;
  url: string;
  scope: string;
  expires_at: string;
}

export interface InviteResponse {
  /** Returned exactly once; only its sha256 is stored. */
  code: string;
  expires_at: string;
}
