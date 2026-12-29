// Storage is disk-first, with optional asynchronous replication to S3-compatible
// object storage (Cloudflare R2).
//
// Read path  : always the local disk (fast, and the point of being disk-first).
// Write path : `putPrimary` on upload; the worker calls `replicate` afterwards.
// Restore    : `getReplica` pulls originals back when rebuilding.

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { R2Config } from './config.ts';

/** Content-addressed key for the untouched original. */
export function originalKey(shaHex: string): string {
  return `blobs/${shaHex.slice(0, 2)}/${shaHex}/original`;
}

/** Content-addressed key for a derived variant. */
export function derivativeKey(shaHex: string, variant: string): string {
  return `blobs/${shaHex.slice(0, 2)}/${shaHex}/${variant}.webp`;
}

/** Storage keys are hex/uuid-shaped; reject anything that could escape the root. */
function assertSafeKey(key: string): void {
  if (!/^[a-zA-Z0-9/_.-]+$/.test(key) || key.includes('..') || key.startsWith('/')) {
    throw new Error(`unsafe storage key: ${key}`);
  }
}

export class Storage {
  private readonly root: string;
  private readonly replica: S3Client | null;
  private readonly bucket: string | null;

  constructor(mediaRoot: string, r2: R2Config | null) {
    this.root = resolve(mediaRoot);
    if (r2) {
      this.replica = new S3Client({
        region: 'auto',
        endpoint: r2.endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey },
      });
      this.bucket = r2.bucket;
    } else {
      this.replica = null;
      this.bucket = null;
    }
  }

  static async create(mediaRoot: string, r2: R2Config | null): Promise<Storage> {
    await mkdir(mediaRoot, { recursive: true });
    return new Storage(mediaRoot, r2);
  }

  get replicaEnabled(): boolean {
    return this.replica !== null;
  }

  private path(key: string): string {
    assertSafeKey(key);
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error(`unsafe storage key: ${key}`);
    return p;
  }

  async putPrimary(key: string, bytes: Uint8Array): Promise<void> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, bytes);
  }

  async replicate(key: string, bytes: Uint8Array): Promise<void> {
    if (!this.replica || !this.bucket) return;
    await this.replica.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes }),
    );
  }

  async getPrimary(key: string): Promise<Buffer> {
    return readFile(this.path(key));
  }

  async getReplica(key: string): Promise<Buffer> {
    if (!this.replica || !this.bucket) throw new Error('replication is not configured');
    const res = await this.replica.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const body = res.Body as { transformToByteArray(): Promise<Uint8Array> };
    return Buffer.from(await body.transformToByteArray());
  }

  async existsPrimary(key: string): Promise<boolean> {
    try {
      await stat(this.path(key));
      return true;
    } catch {
      return false;
    }
  }

  async deletePrimary(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }

  async deleteReplica(key: string): Promise<void> {
    if (!this.replica || !this.bucket) return;
    await this.replica.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Whether an object exists in the replica (used by diagnostics/tests). */
  async existsReplica(key: string): Promise<boolean> {
    if (!this.replica || !this.bucket) return false;
    try {
      await this.replica.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }
}
