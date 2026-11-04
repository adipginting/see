//! Pure-Rust ingest pipeline: JPEG/PNG only (HEIC is rejected at the API edge),
//! EXIF orientation applied, resized to fixed variants, re-encoded as WebP.
//! Re-encoding drops EXIF/GPS from derivatives; the original is kept byte-for-byte.

use image::imageops::FilterType;
use image::{DynamicImage, ImageFormat, ImageReader};

use crate::error::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Variant {
    Thumb,
    Medium,
    Large,
}

impl Variant {
    pub const ALL: [Variant; 3] = [Variant::Thumb, Variant::Medium, Variant::Large];

    pub fn max_edge(self) -> u32 {
        match self {
            Variant::Thumb => 400,
            Variant::Medium => 1280,
            Variant::Large => 2048,
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Variant::Thumb => "thumb",
            Variant::Medium => "medium",
            Variant::Large => "large",
        }
    }
}

pub struct Derived {
    pub variant: Variant,
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

/// Sniff the real format from magic bytes; never trust `Content-Type`.
pub fn sniff_format(bytes: &[u8]) -> Result<ImageFormat, AppError> {
    match image::guess_format(bytes) {
        Ok(f @ (ImageFormat::Jpeg | ImageFormat::Png)) => Ok(f),
        _ => Err(AppError::UnsupportedMediaType),
    }
}

/// Header-only dimension read, used to reject decompression bombs *before*
/// allocating a full bitmap.
pub fn dimensions(original: &[u8]) -> Result<(u32, u32), AppError> {
    let format = sniff_format(original)?;
    let mut reader = ImageReader::new(std::io::Cursor::new(original));
    reader.set_format(format);
    reader
        .into_dimensions()
        .map_err(|e| AppError::BadRequest(format!("cannot read dimensions: {e}")))
}

pub fn derive(original: &[u8], variant: Variant) -> Result<Derived, AppError> {
    let format = sniff_format(original)?;

    let mut reader = ImageReader::new(std::io::Cursor::new(original));
    reader.set_format(format);
    let decoded = reader
        .decode()
        .map_err(|e| AppError::BadRequest(format!("cannot decode image: {e}")))?;

    let oriented = apply_orientation(decoded, exif_orientation(original));
    let resized = fit_within(oriented, variant.max_edge());
    let (width, height) = (resized.width(), resized.height());

    let mut bytes = Vec::new();
    resized
        .write_to(&mut std::io::Cursor::new(&mut bytes), ImageFormat::WebP)
        .map_err(|e| AppError::Internal(anyhow::anyhow!("encoding webp: {e}")))?;

    Ok(Derived {
        variant,
        bytes,
        width,
        height,
    })
}

fn exif_orientation(original: &[u8]) -> u32 {
    let mut cursor = std::io::Cursor::new(original);
    let mut reader = std::io::BufReader::new(&mut cursor);
    match exif::Reader::new().read_from_container(&mut reader) {
        Ok(exif) => exif
            .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
            .and_then(|field| field.value.get_uint(0))
            .unwrap_or(1),
        Err(_) => 1,
    }
}

fn apply_orientation(img: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

fn fit_within(img: DynamicImage, max_edge: u32) -> DynamicImage {
    let (w, h) = (img.width(), img.height());
    let longest = w.max(h);
    if longest <= max_edge {
        return img;
    }
    let scale = max_edge as f32 / longest as f32;
    let nw = ((w as f32 * scale).round() as u32).max(1);
    let nh = ((h as f32 * scale).round() as u32).max(1);
    img.resize_exact(nw, nh, FilterType::Lanczos3)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, RgbImage};

    fn tiny_png() -> Vec<u8> {
        let img = RgbImage::from_fn(64, 48, |x, y| {
            image::Rgb([(x * 3) as u8, (y * 5) as u8, 128])
        });
        let mut out = Vec::new();
        DynamicImage::ImageRgb8(img)
            .write_to(&mut std::io::Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn derives_webp_for_each_variant() {
        let png = tiny_png();
        for variant in Variant::ALL {
            let derived = derive(&png, variant).unwrap();
            assert_eq!(&derived.bytes[0..4], b"RIFF", "not a RIFF container");
            assert_eq!(&derived.bytes[8..12], b"WEBP", "not a WebP payload");
            assert!(derived.width <= variant.max_edge() && derived.height <= variant.max_edge());
        }
    }

    #[test]
    fn rejects_non_jpeg_png_input() {
        assert!(matches!(
            sniff_format(b"\x00\x01\x02\x03"),
            Err(AppError::UnsupportedMediaType)
        ));
    }
}
