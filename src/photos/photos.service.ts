import { Inject, Injectable } from '@nestjs/common';
import { badRequest, forbidden, notFound, payloadTooLarge, unsupportedMediaType } from '../common/http.ts';
import type { PhotoDto, PhotoRow } from '../common/types.ts';
import { photoDto, isAdmin } from '../common/types.ts';
import { DERIVE, enqueue, enqueueOnce, GC_BLOB, REPLICATE } from '../jobs.ts';
import { APP_STORAGE } from '../config.module.ts';
import { DATABASE_POOL, withTransaction, type Pool } from '../database/db.ts';
import { newId } from '../ids.ts';
import { dimensions, mimeFor, sniffFormat } from '../image.ts';
import { originalKey, type Storage } from '../storage.ts';
import { hex, sha256 } from '../util.ts';
import { MAX_UPLOAD_BYTES } from '../common/limits.ts';
import type { UserRow } from '../common/types.ts';

export const MAX_PIXELS = 80_000_000;

export const PHOTO_SELECT = `select p.id, p.owner_id, p.blob_sha256, p.original_filename,
        p.caption, p.alt, p.visibility, p.status, p.created_at,
        b.width, b.height, u.handle as owner_handle, u.display_name as owner_display_name
   from photos p
   join blobs b on b.sha256 = p.blob_sha256
   join users u on u.id = p.owner_id`;

@Injectable()
export class PhotosService {
  constructor(
    @Inject(DATABASE_POOL) private readonly db: Pool,
    @Inject(APP_STORAGE) private readonly storage: Storage,
  ) {}

  async loadPhoto(id: string): Promise<PhotoRow> {
    const { rows } = await this.db.query<PhotoRow>(`${PHOTO_SELECT} where p.id = $1 and p.deleted_at is null`, [id]);
    const row = rows[0];
    if (!row) throw notFound();
    return row;
  }

  /**
   * Core ingest: sniff, cap, content-address, store original, enqueue derive.
   * Shared by the HTTP handler and integration tests.
   */
  async ingest(
    owner: Pick<UserRow, 'id'>,
    filename: string,
    visibility: string,
    data: Uint8Array,
  ): Promise<PhotoDto> {
    const format = sniffFormat(data);
    if (!format) throw unsupportedMediaType();
    const mime = mimeFor(format);

    const { width, height } = await dimensions(data);
    if (width * height > MAX_PIXELS) throw badRequest('image exceeds 80 megapixels');

    const shaBytes = sha256(data);
    const shaHex = hex(shaBytes);

    const { photoId, replicationStatus } = await withTransaction(this.db, async (tx) => {
      const blob = await tx.query<{ ref_count: number; replication_status: string }>(
        `insert into blobs (sha256, byte_size, mime, width, height, ref_count)
         values ($1, $2, $3, $4, $5, 1)
         on conflict (sha256) do update set ref_count = blobs.ref_count + 1
         returning ref_count, replication_status`,
        [shaBytes, data.length, mime, width, height],
      );

      const id = newId();
      await tx.query(
        `insert into photos (id, owner_id, blob_sha256, original_filename, visibility, status)
         values ($1, $2, $3, $4, $5, 'processing')`,
        [id, owner.id, shaBytes, filename, visibility],
      );
      return { photoId: id, replicationStatus: blob.rows[0]!.replication_status };
    });

    // Content-addressed: only write bytes the first time we see them.
    const key = originalKey(shaHex);
    if (!(await this.storage.existsPrimary(key))) {
      await this.storage.putPrimary(key, data);
    }

    await enqueueOnce(this.db, DERIVE, shaHex);
    if (this.storage.replicaEnabled && replicationStatus !== 'replicated') {
      await enqueueOnce(this.db, REPLICATE, shaHex);
    }

    return photoDto(await this.loadPhoto(photoId));
  }

  async upload(
    owner: Pick<UserRow, 'id'>,
    file: { originalname?: string; buffer: Buffer } | undefined,
    visibility: string,
  ): Promise<PhotoDto> {
    if (visibility !== 'community' && visibility !== 'private') {
      throw badRequest("visibility must be 'community' or 'private'");
    }
    if (!file) throw badRequest("missing 'file' field");
    if (file.buffer.length > MAX_UPLOAD_BYTES) throw payloadTooLarge();
    if (file.buffer.length === 0) throw badRequest('empty upload');
    return this.ingest(owner, file.originalname || 'upload', visibility, new Uint8Array(file.buffer));
  }

  async feed(viewer: string, limitRaw: number | undefined): Promise<PhotoDto[]> {
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw!), 1), 100) : 60;
    const { rows } = await this.db.query<PhotoRow>(
      `${PHOTO_SELECT}
        where p.deleted_at is null and (p.visibility = 'community' or p.owner_id = $1)
        order by p.created_at desc, p.id desc
        limit $2`,
      [viewer, limit],
    );
    return rows.map(photoDto);
  }

  async detail(viewer: string, id: string): Promise<PhotoDto> {
    const row = await this.loadPhoto(id);
    if (row.visibility === 'private' && row.owner_id !== viewer) throw notFound();
    return photoDto(row);
  }

  async remove(viewer: UserRow, id: string): Promise<void> {
    const row = await this.loadPhoto(id);
    const isOwner = row.owner_id === viewer.id;
    const isAdminCommunity = isAdmin(viewer) && row.visibility === 'community';
    if (!isOwner && !isAdminCommunity) throw forbidden();

    const refCount = await withTransaction(this.db, async (tx) => {
      await tx.query('update photos set deleted_at = now() where id = $1 and deleted_at is null', [id]);
      const { rows } = await tx.query<{ ref_count: number }>(
        'update blobs set ref_count = ref_count - 1 where sha256 = $1 returning ref_count',
        [row.blob_sha256],
      );
      return rows[0]!.ref_count;
    });

    if (refCount === 0) {
      await enqueue(this.db, GC_BLOB, hex(row.blob_sha256));
    }
  }
}
