import { Inject, Injectable } from '@nestjs/common';
import { notFound } from '../common/http.ts';
import { APP_STORAGE } from '../config.module.ts';
import { DATABASE_POOL, type Pool } from '../database/db.ts';
import { VARIANTS, type Variant } from '../image.ts';
import { derivativeKey, originalKey, type Storage } from '../storage.ts';
import { unhex } from '../util.ts';

export function variantFromFile(file: string): Variant | null {
  if (!file.endsWith('.webp')) return null;
  const v = file.slice(0, -'.webp'.length);
  return (VARIANTS as readonly string[]).includes(v) ? (v as Variant) : null;
}

function sanitize(name: string): string {
  return [...name.replace(/["\\\r\n]/g, '')].slice(0, 128).join('');
}

@Injectable()
export class MediaService {
  constructor(
    @Inject(DATABASE_POOL) private readonly db: Pool,
    @Inject(APP_STORAGE) private readonly storage: Storage,
  ) {}

  private async canView(userId: string, shaBytes: Buffer): Promise<boolean> {
    const { rows } = await this.db.query<{ exists: boolean }>(
      `select exists(
         select 1 from photos
          where blob_sha256 = $1 and deleted_at is null
            and (visibility = 'community' or owner_id = $2))`,
      [shaBytes, userId],
    );
    return rows[0]?.exists ?? false;
  }

  async original(userId: string, shaHex: string): Promise<{ bytes: Uint8Array; mime: string; filename: string }> {
    const shaBytes = unhex(shaHex);
    if (!shaBytes) throw notFound();
    if (!(await this.canView(userId, shaBytes))) throw notFound();

    const meta = await this.db.query<{ mime: string; original_filename: string }>(
      `select b.mime, p.original_filename
         from photos p join blobs b on b.sha256 = p.blob_sha256
        where p.blob_sha256 = $1 and p.deleted_at is null
        order by p.created_at limit 1`,
      [shaBytes],
    );
    const row = meta.rows[0];
    if (!row) throw notFound();

    const bytes = await this.storage.getPrimary(originalKey(shaHex)).catch(() => null);
    if (!bytes) throw notFound();
    return { bytes: new Uint8Array(bytes), mime: row.mime, filename: sanitize(row.original_filename) };
  }

  async derivative(userId: string, shaHex: string, file: string): Promise<Uint8Array> {
    const variant = variantFromFile(file);
    if (!variant) throw notFound();
    const shaBytes = unhex(shaHex);
    if (!shaBytes) throw notFound();
    if (!(await this.canView(userId, shaBytes))) throw notFound();

    const bytes = await this.storage.getPrimary(derivativeKey(shaHex, variant)).catch(() => null);
    if (!bytes) throw notFound();
    return new Uint8Array(bytes);
  }
}
