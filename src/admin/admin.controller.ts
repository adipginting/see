import { Controller, Inject, Post, UseGuards } from '@nestjs/common';
import { AdminGuard, CsrfGuard, CurrentUser, SessionGuard } from '../common/guards.ts';
import type { InviteResponse, UserRow } from '../common/types.ts';
import { newToken, tokenHash } from '../auth.ts';
import { APP_CONFIG } from '../config.module.ts';
import type { Config } from '../config.ts';
import { DATABASE_POOL, type Pool } from '../database/db.ts';
import { newId } from '../ids.ts';

@Controller('api/admin')
@UseGuards(SessionGuard, CsrfGuard, AdminGuard)
export class AdminController {
  constructor(
    @Inject(DATABASE_POOL) private readonly db: Pool,
    @Inject(APP_CONFIG) private readonly config: Config,
  ) {}

  @Post('invites')
  async createInvite(@CurrentUser() admin: UserRow): Promise<InviteResponse> {
    const code = newToken();
    const { rows } = await this.db.query<{ expires_at: Date }>(
      'insert into invites (id, code_hash, created_by, expires_at) values ($1, $2, $3, now() + make_interval(hours => $4)) returning expires_at',
      [newId(), tokenHash(code), admin.id, this.config.inviteTtlHours],
    );
    return { code, expires_at: rows[0]!.expires_at.toISOString() };
  }
}
