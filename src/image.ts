// Ingest pipeline: JPEG/PNG only (HEIC is rejected at the API edge), EXIF
// orientation applied, resized to fixed variants, re-encoded as WebP.
// Re-encoding drops EXIF/GPS from derivatives; the original is kept byte-for-byte.

import sharp from 'sharp';
import { badRequest, unsupportedMediaType } from './common/http.ts';

export type Variant = 'thumb' | 'medium' | 'large';
export const VARIANTS: readonly Variant[] = ['thumb', 'medium', 'large'];

const MAX_EDGE: Record<Variant, number> = {
  thumb: 400,
  medium: 1280,
  large: 2048,
};

export function variantMaxEdge(v: Variant): number {
  return MAX_EDGE[v];
}

export interface Derived {
  variant: Variant;
  bytes: Buffer;
  width: number;
  height: number;
}

export type ImageFormat = 'jpeg' | 'png';

/** Sniff the real format from magic bytes; never trust `Content-Type`. */
export function sniffFormat(bytes: Uint8Array): ImageFormat | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }
  return null;
}

export function mimeFor(format: ImageFormat): 'image/jpeg' | 'image/png' {
  return format === 'jpeg' ? 'image/jpeg' : 'image/png';
}

/** Header-only dimension read, used to reject decompression bombs *before* decoding. */
export async function dimensions(original: Uint8Array): Promise<{ width: number; height: number }> {
  if (!sniffFormat(original)) throw unsupportedMediaType();
  try {
    const meta = await sharp(original, { failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) throw new Error('missing dimensions');
    return { width: meta.width, height: meta.height };
  } catch (e) {
    throw badRequest(`cannot read dimensions: ${(e as Error).message}`);
  }
}

/**
 * Decode (applying EXIF orientation), fit within the variant's max edge using
 * Lanczos3, and encode lossless WebP. Metadata is stripped by default.
 */
export async function derive(original: Uint8Array, variant: Variant): Promise<Derived> {
  if (!sniffFormat(original)) throw unsupportedMediaType();
  try {
    const { data, info } = await sharp(original, { failOn: 'none' })
      .rotate() // EXIF orientation
      .resize({
        width: MAX_EDGE[variant],
        height: MAX_EDGE[variant],
        fit: 'inside',
        withoutEnlargement: true,
        kernel: sharp.kernel.lanczos3,
      })
      .webp({ lossless: true })
      .toBuffer({ resolveWithObject: true });
    return { variant, bytes: data, width: info.width, height: info.height };
  } catch (e) {
    throw badRequest(`cannot decode image: ${(e as Error).message}`);
  }
}
