import { describe, expect, it } from 'vitest';
import { hashPassword, newToken, tokenHash, verifyPassword } from '../../src/auth.ts';
import { derive, dimensions, sniffFormat, VARIANTS } from '../../src/image.ts';
import { backoffSecs } from '../../src/jobs.ts';
import { RateLimiter } from '../../src/ratelimit.ts';
import { derivativeKey, originalKey } from '../../src/storage.ts';
import { hex, sha256, sha256Hex, unhex } from '../../src/util.ts';
import sharp from 'sharp';

async function tinyPng(width = 64, height = 48): Promise<Uint8Array> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 3) & 0xff;
      raw[i + 1] = (y * 5) & 0xff;
      raw[i + 2] = 128;
    }
  }
  return new Uint8Array(await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer());
}

describe('util', () => {
  it('hex roundtrip', () => {
    const raw = Buffer.from([0x00, 0x0f, 0xff, 0xab]);
    expect(hex(raw)).toBe('000fffab');
    expect(unhex('000fffab')).toEqual(raw);
    expect(unhex('abc')).toBeNull();
    expect(unhex('zz')).toBeNull();
    expect(sha256(Buffer.from('abc')).length).toBe(32);
    expect(sha256Hex(Buffer.from('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('auth', () => {
  it('password roundtrip', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword('correct horse battery staple', hash)).toBe(true);
    expect(await verifyPassword('wrong', hash)).toBe(false);
    expect(await verifyPassword('x', 'not-a-hash')).toBe(false);
  });

  it('tokens are unique and hashed', () => {
    const a = newToken();
    const b = newToken();
    expect(a).not.toBe(b);
    expect(tokenHash(a).equals(tokenHash(b))).toBe(false);
    expect(tokenHash(a).length).toBe(32);
  });
});

describe('rate limiter', () => {
  it('blocks after max failures', () => {
    const rl = new RateLimiter(3, 60_000);
    expect(rl.check('k').ok).toBe(true);
    for (let i = 0; i < 3; i++) rl.recordFailure('k');
    expect(rl.check('k').ok).toBe(false);
    rl.clear('k');
    expect(rl.check('k').ok).toBe(true);
  });

  it('window expiry unblocks', async () => {
    const rl = new RateLimiter(1, 30);
    rl.recordFailure('k');
    expect(rl.check('k').ok).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(rl.check('k').ok).toBe(true);
  });
});

describe('storage keys', () => {
  it('content-addressed layout', () => {
    const sha = 'be67abcdef';
    expect(originalKey(sha)).toBe('blobs/be/be67abcdef/original');
    expect(derivativeKey(sha, 'thumb')).toBe('blobs/be/be67abcdef/thumb.webp');
  });
});

describe('jobs', () => {
  it('backoff is capped exponential', () => {
    expect(backoffSecs(1)).toBe(2);
    expect(backoffSecs(3)).toBe(8);
    expect(backoffSecs(8)).toBe(256);
    expect(backoffSecs(20)).toBe(256);
  });
});

describe('image pipeline', () => {
  it('sniffs jpeg/png and rejects others', async () => {
    const png = await tinyPng();
    expect(sniffFormat(png)).toBe('png');
    expect(sniffFormat(Buffer.from([0x00, 0x01, 0x02, 0x03]))).toBeNull();
    const jpeg = await sharp(png).jpeg().toBuffer();
    expect(sniffFormat(jpeg)).toBe('jpeg');
    await expect(dimensions(Buffer.from([0, 1, 2, 3]))).rejects.toMatchObject({ status: 415 });
  });

  it('derives webp for each variant', async () => {
    const png = await tinyPng();
    expect(await dimensions(png)).toEqual({ width: 64, height: 48 });
    for (const variant of VARIANTS) {
      const derived = await derive(png, variant);
      expect(derived.bytes.subarray(0, 4).toString('latin1')).toBe('RIFF');
      expect(derived.bytes.subarray(8, 12).toString('latin1')).toBe('WEBP');
      expect(derived.width).toBeLessThanOrEqual(400);
      expect(derived.height).toBeLessThanOrEqual(400);
    }
  });

  it('downscales to the variant max edge and applies EXIF orientation', async () => {
    const big = await tinyPng(1000, 500);
    const d = await derive(big, 'thumb');
    expect(d.width).toBe(400);
    expect(d.height).toBe(200);

    // A 200x100 JPEG tagged "orientation = 6" (rotate 90°) should come out 100x200.
    const rotated = await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 200, g: 100, b: 50 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const out = await derive(new Uint8Array(rotated), 'large');
    expect(out.width).toBe(100);
    expect(out.height).toBe(200);
  });
});
