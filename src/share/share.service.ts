// Read-only public share links.
//
// Only `community` content can be shared — a `private` photo cannot be exposed
// even by its owner (flip it to community first). Share views serve derivatives
// only, never originals, and links are expiring and revocable.

import { Inject, Injectable } from '@nestjs/common';
import { newToken, tokenHash } from '../auth.ts';
import { badRequest, notFound } from '../common/http.ts';
import type { PhotoRow, ShareLinkResponse, ShareView } from '../common/types.ts';
import { photoDtoShared } from '../common/types.ts';
import { APP_CONFIG, APP_STORAGE } from '../config.module.ts';
import type { Config } from '../config.ts';
import { DATABASE_POOL, type Pool } from '../database/db.ts';
import { newId } from '../ids.ts';
import { variantFromFile } from '../media/media.service.ts';
import { PHOTO_SELECT } from '../photos/photos.service.ts';
import { derivativeKey, type Storage } from '../storage.ts';
import { unhex } from '../util.ts';

interface LinkRow {
  id: string;
  scope: string;
  photo_id: string | null;
  board_id: string | null;
}

@Injectable()
export class ShareService {
  constructor(
    @Inject(DATABASE_POOL) private readonly db: Pool,
    @Inject(APP_CONFIG) private readonly config: Config,
    @Inject(APP_STORAGE) private readonly storage: Storage,
  ) {}

  private async lookup(token: string): Promise<LinkRow | null> {
    const { rows } = await this.db.query<LinkRow>(
      `select id, scope, photo_id, board_id
         from share_links
        where token_hash = $1 and revoked_at is null
          and (expires_at is null or expires_at > now())`,
      [tokenHash(token)],
    );
    return rows[0] ?? null;
  }

  async create(creator: string, scope: string, id: string): Promise<ShareLinkResponse> {
    const token = newToken();
    const expiresAt = new Date(Date.now() + 30 * 86400 * 1000);
    const linkId = newId();

    if (scope === 'photo') {
      // Public content only: private photos are never shareable.
      const ok = await this.db.query<{ exists: boolean }>(
        "select exists(select 1 from photos where id = $1 and deleted_at is null and visibility = 'community')",
        [id],
      );
      if (!ok.rows[0]?.exists) throw notFound();
      await this.db.query(
        `insert into share_links (id, token_hash, scope, photo_id, created_by, expires_at)
         values ($1, $2, 'photo', $3, $4, $5)`,
        [linkId, tokenHash(token), id, creator, expiresAt],
      );
    } else if (scope === 'board') {
      const ok = await this.db.query<{ exists: boolean }>(
        'select exists(select 1 from boards where id = $1 and deleted_at is null)',
        [id],
      );
      if (!ok.rows[0]?.exists) throw notFound();
      await this.db.query(
        `insert into share_links (id, token_hash, scope, board_id, created_by, expires_at)
         values ($1, $2, 'board', $3, $4, $5)`,
        [linkId, tokenHash(token), id, creator, expiresAt],
      );
    } else {
      throw badRequest("scope must be 'photo' or 'board'");
    }

    return {
      url: `${this.config.publicBaseUrl}/s/${token}`,
      token,
      scope,
      expires_at: expiresAt.toISOString(),
    };
  }

  async view(token: string): Promise<ShareView> {
    const link = await this.lookup(token);
    if (!link) throw notFound();

    await this.db.query('update share_links set view_count = view_count + 1 where id = $1', [link.id]);

    if (link.scope === 'photo') {
      if (!link.photo_id) throw notFound();
      const { rows } = await this.db.query<PhotoRow>(
        `${PHOTO_SELECT} where p.id = $1 and p.deleted_at is null and p.visibility = 'community'`,
        [link.photo_id],
      );
      const row = rows[0];
      if (!row) throw notFound();
      return { scope: 'photo', board: null, photo: photoDtoShared(row, token), photos: [] };
    }

    if (link.scope === 'board') {
      if (!link.board_id) throw notFound();
      const board = await this.db.query<{ id: string; name: string; description: string | null }>(
        'select id, name, description from boards where id = $1 and deleted_at is null',
        [link.board_id],
      );
      const info = board.rows[0];
      if (!info) throw notFound();

      const { rows } = await this.db.query<PhotoRow>(
        `${PHOTO_SELECT}
         join board_photos bp on bp.photo_id = p.id
         where bp.board_id = $1 and p.deleted_at is null and p.visibility = 'community'
         order by bp.position nulls last, bp.added_at desc`,
        [link.board_id],
      );
      return { scope: 'board', board: info, photo: null, photos: rows.map((r) => photoDtoShared(r, token)) };
    }

    throw notFound();
  }

  /** Token-scoped derivative bytes for the public share view. */
  async media(token: string, shaHex: string, file: string): Promise<Uint8Array> {
    const variant = variantFromFile(file);
    if (!variant) throw notFound();

    const link = await this.lookup(token);
    if (!link) throw notFound();

    const shaBytes = unhex(shaHex);
    if (!shaBytes) throw notFound();

    let allowed = false;
    if (link.scope === 'photo' && link.photo_id) {
      const r = await this.db.query<{ exists: boolean }>(
        `select exists(
           select 1 from photos
            where id = $1 and blob_sha256 = $2
              and deleted_at is null and visibility = 'community')`,
        [link.photo_id, shaBytes],
      );
      allowed = r.rows[0]?.exists ?? false;
    } else if (link.scope === 'board' && link.board_id) {
      const r = await this.db.query<{ exists: boolean }>(
        `select exists(
           select 1 from board_photos bp
           join photos p on p.id = bp.photo_id
          where bp.board_id = $1 and p.blob_sha256 = $2
            and p.deleted_at is null and p.visibility = 'community')`,
        [link.board_id, shaBytes],
      );
      allowed = r.rows[0]?.exists ?? false;
    }
    if (!allowed) throw notFound();

    const bytes = await this.storage.getPrimary(derivativeKey(shaHex, variant)).catch(() => null);
    if (!bytes) throw notFound();
    return new Uint8Array(bytes);
  }
}
