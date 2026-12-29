// Boards are collections, not access control (Q13 = C): every member can view
// any board, and adding a photo to a board never changes the photo's visibility.
// Only the board owner can rename, delete, or add/remove photos.

import { Inject, Injectable } from '@nestjs/common';
import { charCount } from '../common/body.ts';
import { badRequest, forbidden, notFound } from '../common/http.ts';
import type { BoardDetail, BoardDto, BoardRow, PhotoRow } from '../common/types.ts';
import { boardDto, photoDto } from '../common/types.ts';
import { DATABASE_POOL, type Pool } from '../database/db.ts';
import { newId } from '../ids.ts';
import { PHOTO_SELECT } from '../photos/photos.service.ts';

/** `$1` is always the viewer id (used to filter photo visibility/counts). */
const BOARD_SELECT = `select b.id, b.owner_id, b.name, b.description, b.created_at, b.updated_at,
        (select count(*)
           from board_photos bp
           join photos p on p.id = bp.photo_id
          where bp.board_id = b.id and p.deleted_at is null
            and (p.visibility = 'community' or p.owner_id = $1)) as photo_count
   from boards b`;

@Injectable()
export class BoardsService {
  constructor(@Inject(DATABASE_POOL) private readonly db: Pool) {}

  async loadBoard(viewer: string, id: string): Promise<BoardDto> {
    const { rows } = await this.db.query<BoardRow>(`${BOARD_SELECT} where b.id = $2 and b.deleted_at is null`, [viewer, id]);
    const row = rows[0];
    if (!row) throw notFound();
    return boardDto(row);
  }

  private async ensureOwner(userId: string, boardId: string): Promise<void> {
    const { rows } = await this.db.query<{ owner_id: string }>(
      'select owner_id from boards where id = $1 and deleted_at is null',
      [boardId],
    );
    const owner = rows[0]?.owner_id;
    if (owner === undefined) throw notFound();
    if (owner !== userId) throw forbidden();
  }

  async list(viewer: string): Promise<BoardDto[]> {
    const { rows } = await this.db.query<BoardRow>(
      `${BOARD_SELECT} where b.deleted_at is null order by b.updated_at desc limit 200`,
      [viewer],
    );
    return rows.map(boardDto);
  }

  async create(viewer: string, nameRaw: string, descriptionRaw: string | null | undefined): Promise<BoardDto> {
    const name = nameRaw.trim();
    if (name === '' || charCount(name) > 80) throw badRequest('board name must be 1-80 characters');
    const desc = descriptionRaw?.trim();
    const description = desc ? desc : null;

    const id = newId();
    await this.db.query('insert into boards (id, owner_id, name, description) values ($1, $2, $3, $4)', [
      id,
      viewer,
      name,
      description,
    ]);
    return this.loadBoard(viewer, id);
  }

  async detail(viewer: string, id: string): Promise<BoardDetail> {
    const board = await this.loadBoard(viewer, id);
    const { rows } = await this.db.query<PhotoRow>(
      `${PHOTO_SELECT}
       join board_photos bp on bp.photo_id = p.id
       where bp.board_id = $1 and p.deleted_at is null
         and (p.visibility = 'community' or p.owner_id = $2)
       order by bp.position nulls last, bp.added_at desc`,
      [id, viewer],
    );
    return { board, photos: rows.map(photoDto) };
  }

  async update(
    viewer: string,
    id: string,
    nameRaw: string | undefined,
    description: string | null | undefined,
  ): Promise<BoardDto> {
    await this.ensureOwner(viewer, id);

    let name: string | null = null;
    if (nameRaw !== undefined) {
      const n = nameRaw.trim();
      if (n !== '') {
        if (charCount(n) > 80) throw badRequest('board name must be 1-80 characters');
        name = n;
      }
    }
    // `description: null` clears it; `undefined` leaves it unchanged.
    const desc = description ? description.trim() : null;

    await this.db.query(
      `update boards
          set name = coalesce($2, name),
              description = coalesce($3, description),
              updated_at = now()
        where id = $1 and deleted_at is null`,
      [id, name, desc],
    );
    return this.loadBoard(viewer, id);
  }

  async remove(viewer: string, id: string): Promise<void> {
    await this.ensureOwner(viewer, id);
    // Join rows cascade on hard delete; photos survive (they just become unfiled).
    await this.db.query('update boards set deleted_at = now() where id = $1', [id]);
  }

  async addPhoto(viewer: string, id: string, photoId: string): Promise<void> {
    await this.ensureOwner(viewer, id);

    // You may add any photo you can see: community, or your own private one.
    const visible = await this.db.query<{ exists: boolean }>(
      `select exists(
         select 1 from photos
          where id = $1 and deleted_at is null
            and (visibility = 'community' or owner_id = $2))`,
      [photoId, viewer],
    );
    if (!visible.rows[0]?.exists) throw notFound();

    await this.db.query(
      'insert into board_photos (board_id, photo_id, added_by) values ($1, $2, $3) on conflict do nothing',
      [id, photoId, viewer],
    );
    await this.db.query('update boards set updated_at = now() where id = $1', [id]);
  }

  async removePhoto(viewer: string, id: string, photoId: string): Promise<void> {
    await this.ensureOwner(viewer, id);
    await this.db.query('delete from board_photos where board_id = $1 and photo_id = $2', [id, photoId]);
  }
}
