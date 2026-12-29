import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { sha256 } from './util.ts';

/** Opaque 256-bit session/invite/share token, hex-encoded. */
export function newToken(): string {
  return randomBytes(32).toString('hex');
}

/** Tokens and codes are stored as sha256 digests, never in plaintext. */
export function tokenHash(token: string): Buffer {
  return sha256(Buffer.from(token, 'utf8'));
}

/** Argon2id with library defaults (matches the previous Rust backend's hashes). */
export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  try {
    return await argon2.verify(storedHash, password);
  } catch {
    return false;
  }
}
