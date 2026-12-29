import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Patch,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { CsrfGuard, CurrentUser, SessionGuard } from '../common/guards.ts';
import { issueSessionCookies } from '../common/session.ts';
import { userDto, type UserDto, type UserRow } from '../common/types.ts';
import { BadRequestException, ConflictException, UnauthorizedException } from '@nestjs/common';
import { charCount, HANDLE_RE, parseBody } from '../common/body.ts';
import { hashPassword, newToken, tokenHash, verifyPassword } from '../auth.ts';
import { APP_CONFIG } from '../config.module.ts';
import type { Config } from '../config.ts';
import { DATABASE_POOL, withTransaction, type Pool } from '../database/db.ts';
import { newId } from '../ids.ts';

const UpdateProfile = z.object({
  display_name: z.string().optional(),
  handle: z.string().optional(),
});

const ChangePassword = z.object({
  current_password: z.string(),
  new_password: z.string(),
});

@Controller('api/me')
export class MeController {
  constructor(
    @Inject(DATABASE_POOL) private readonly db: Pool,
    @Inject(APP_CONFIG) private readonly config: Config,
  ) {}

  @Get()
  @UseGuards(SessionGuard)
  me(@CurrentUser() user: UserRow): UserDto {
    return userDto(user);
  }

  @Patch()
  @UseGuards(SessionGuard, CsrfGuard)
  async updateMe(@CurrentUser() auth: UserRow, @Body() raw: unknown): Promise<UserDto> {
    const body = parseBody(raw, UpdateProfile);

    let displayName: string | null = null;
    if (body.display_name !== undefined) {
      const s = body.display_name.trim();
      if (s !== '') {
        if (charCount(s) > 60) throw new BadRequestException('display name must be 1-60 characters');
        displayName = s;
      }
    }

    let handle: string | null = null;
    if (body.handle !== undefined) {
      const s = body.handle.trim().toLowerCase();
      if (s !== '') {
        if (!HANDLE_RE.test(s)) {
          throw new BadRequestException('handle must be 3-32 chars of a-z, 0-9, _ or -');
        }
        const taken = await this.db.query<{ exists: boolean }>(
          'select exists(select 1 from users where lower(handle) = lower($1) and id <> $2)',
          [s, auth.id],
        );
        if (taken.rows[0]?.exists) throw new ConflictException('handle already taken');
        handle = s;
      }
    }

    const { rows } = await this.db.query<UserRow>(
      `update users
          set display_name = coalesce($2, display_name),
              handle = coalesce($3, handle)
        where id = $1
        returning id, email, handle, display_name, password_hash, role, created_at`,
      [auth.id, displayName, handle],
    );
    return userDto(rows[0]!);
  }

  /**
   * Changing the password revokes every session and issues a fresh one for this
   * client, so other devices are logged out but the current one is not.
   */
  @Post('password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(SessionGuard, CsrfGuard)
  async changePassword(
    @CurrentUser() auth: UserRow,
    @Body() raw: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const body = parseBody(raw, ChangePassword);

    if (body.new_password.length < 12) {
      throw new BadRequestException('password must be at least 12 characters');
    }

    const current = await this.db.query<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [auth.id],
    );
    if (!(await verifyPassword(body.current_password, current.rows[0]!.password_hash))) {
      throw new UnauthorizedException();
    }

    const passwordHash = await hashPassword(body.new_password);
    const token = newToken();
    await withTransaction(this.db, async (tx) => {
      await tx.query('update users set password_hash = $2 where id = $1', [auth.id, passwordHash]);
      await tx.query('delete from sessions where user_id = $1', [auth.id]);
      await tx.query(
        'insert into sessions (id, user_id, token_hash, expires_at) values ($1, $2, $3, now() + make_interval(days => $4))',
        [newId(), auth.id, tokenHash(token), this.config.sessionTtlDays],
      );
    });

    issueSessionCookies(res, this.config, token, newToken());
  }
}
