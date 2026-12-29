import { Controller, Get, Inject, Param, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../common/guards.ts';
import type { Actor } from '../common/types.ts';
import { DATABASE_POOL, type Pool } from '../database/db.ts';
import { isUuid } from '../ids.ts';
import { NotFoundException } from '@nestjs/common';

/** Member-visible profile (no email). */
@Controller('api/users')
@UseGuards(SessionGuard)
export class UsersController {
  constructor(@Inject(DATABASE_POOL) private readonly db: Pool) {}

  @Get(':id')
  async getUser(@Param('id') id: string): Promise<Actor> {
    if (!isUuid(id)) throw new NotFoundException();
    const { rows } = await this.db.query<Actor>(
      'select id, handle, display_name from users where id = $1 and disabled_at is null',
      [id],
    );
    const row = rows[0];
    if (!row) throw new NotFoundException();
    return row;
  }
}
