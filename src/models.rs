use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct User {
    pub id: Uuid,
    pub email: String,
    pub handle: String,
    pub display_name: String,
    pub password_hash: String,
    pub role: String,
    pub created_at: DateTime<Utc>,
}

impl User {
    pub fn is_admin(&self) -> bool {
        self.role == "admin"
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct UserDto {
    pub id: Uuid,
    pub email: String,
    pub handle: String,
    pub display_name: String,
    pub role: String,
}

impl From<&User> for UserDto {
    fn from(user: &User) -> Self {
        Self {
            id: user.id,
            email: user.email.clone(),
            handle: user.handle.clone(),
            display_name: user.display_name.clone(),
            role: user.role.clone(),
        }
    }
}

/// A user as seen by other members (no email).
#[derive(Debug, Clone, Serialize)]
pub struct Actor {
    pub id: Uuid,
    pub handle: String,
    pub display_name: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateProfile {
    pub display_name: Option<String>,
    pub handle: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ChangePassword {
    pub current_password: String,
    pub new_password: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateShareLink {
    /// "photo" or "board".
    pub scope: String,
    pub id: Uuid,
}

#[derive(Debug, Serialize)]
pub struct ShareLinkResponse {
    /// Returned exactly once; only its sha256 is stored.
    pub token: String,
    pub url: String,
    pub scope: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SharedBoardInfo {
    pub id: Uuid,
    pub name: String,
    pub description: Option<String>,
}

/// Public payload for `/api/share/{token}`. Derivatives only; never originals.
#[derive(Debug, Clone, Serialize)]
pub struct ShareView {
    pub scope: String,
    pub board: Option<SharedBoardInfo>,
    pub photo: Option<PhotoDto>,
    pub photos: Vec<PhotoDto>,
}

#[derive(Debug, Clone, sqlx::FromRow, Serialize)]
pub struct BoardDto {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub name: String,
    pub description: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Count of photos in the board the viewer is allowed to see.
    pub photo_count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BoardDetail {
    pub board: BoardDto,
    pub photos: Vec<PhotoDto>,
}

#[derive(Debug, Deserialize)]
pub struct CreateBoard {
    pub name: String,
    pub description: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateBoard {
    pub name: Option<String>,
    pub description: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AddPhotoToBoard {
    pub photo_id: Uuid,
}

/// Row shape for feed/detail queries (photo joined with its blob).
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct PhotoRow {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub blob_sha256: Vec<u8>,
    pub original_filename: String,
    pub caption: Option<String>,
    pub alt: Option<String>,
    pub visibility: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub width: i32,
    pub height: i32,
    pub owner_handle: String,
    pub owner_display_name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PhotoUrls {
    pub original: String,
    pub thumb: String,
    pub medium: String,
    pub large: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PhotoDto {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub owner: Actor,
    pub filename: String,
    pub caption: Option<String>,
    pub alt: Option<String>,
    pub visibility: String,
    pub status: String,
    pub width: i32,
    pub height: i32,
    pub created_at: DateTime<Utc>,
    pub urls: PhotoUrls,
}

impl PhotoDto {
    pub fn from_row(row: PhotoRow) -> Self {
        let sha = crate::util::hex(&row.blob_sha256);
        let aa = &sha[..2];
        Self {
            id: row.id,
            owner_id: row.owner_id,
            owner: Actor {
                id: row.owner_id,
                handle: row.owner_handle.clone(),
                display_name: row.owner_display_name.clone(),
            },
            filename: row.original_filename,
            caption: row.caption,
            alt: row.alt,
            visibility: row.visibility,
            status: row.status,
            width: row.width,
            height: row.height,
            created_at: row.created_at,
            urls: PhotoUrls {
                original: format!("/media/{aa}/{sha}"),
                thumb: format!("/media/{aa}/{sha}/thumb.webp"),
                medium: format!("/media/{aa}/{sha}/medium.webp"),
                large: format!("/media/{aa}/{sha}/large.webp"),
            },
        }
    }

    /// URLs for the public share view: token-scoped, derivatives only. The
    /// `original` URL deliberately points at the largest derivative, because
    /// originals are never exposed through a share link.
    pub fn from_row_shared(row: PhotoRow, token: &str) -> Self {
        let sha = crate::util::hex(&row.blob_sha256);
        let aa = &sha[..2];
        let base = format!("/s/{token}/{aa}/{sha}");
        Self {
            id: row.id,
            owner_id: row.owner_id,
            owner: Actor {
                id: row.owner_id,
                handle: row.owner_handle.clone(),
                display_name: row.owner_display_name.clone(),
            },
            filename: row.original_filename,
            caption: row.caption,
            alt: row.alt,
            visibility: row.visibility,
            status: row.status,
            width: row.width,
            height: row.height,
            created_at: row.created_at,
            urls: PhotoUrls {
                original: format!("{base}/large.webp"),
                thumb: format!("{base}/thumb.webp"),
                medium: format!("{base}/medium.webp"),
                large: format!("{base}/large.webp"),
            },
        }
    }
}
