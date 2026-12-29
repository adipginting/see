import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { HANDLE_RE, parseBody } from '../common/body.ts';
import { CsrfGuard, SessionGuard } from '../common/guards.ts';
import {
  clearSessionCookies,
  issueSessionCookies,
  SESSION_COOKIE,
} from '../common/session.ts';
import { userDto, type UserDto, type UserRow } from '../common/types.ts';
import { APP_CONFIG } from '../config.module.ts';
import type { Config } from '../config.ts';
import { DATABASE_POOL, withTransaction, type Pool } from '../database/db.ts';
import { hashPassword, newToken, tokenHash, verifyPassword } from '../auth.ts';
import { newId } from '../ids.ts';
import { loginLimiter } from '../ratelimit.ts';

/** Behind Traefik, the client address arrives in `X-Forwarded-For`. */
function clientIp(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff[0] : xff;
  if (raw) {
    const first = raw.split(',')[0]?.trim();
    if (first) return first;
  }
  return (req.headers['x-real-ip'] as string | undefined) || 'unknown';
}

const LoginBody = z.object({ email: z.string(), password: z.string() });

const AcceptInviteBody = z.object({
  code: z.string(),
  email: z.string(),
  handle: z.string(),
  display_name: z.string(),
  password: z.string(),
});

const USER_COLUMNS = 'id, email, handle, display_name, password_hash, role, created_at';

class TooManyRequestsException extends HttpException {
  constructor(readonly retryAfterSecs: number) {
    super('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
  }
}

@Controller('api/auth')
export class AuthController {
  constructor(
    @Inject(DATABASE_POOL) private readonly db: Pool,
    @Inject(APP_CONFIG) private readonly config: Config,
  ) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() raw: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<UserDto> {
    const body = parseBody(raw, LoginBody);

    const limiter = loginLimiter();
    const ipKey = `ip:${clientIp(req)}`;
    const emailKey = `email:${body.email.trim().toLowerCase()}`;
    const ipCheck = limiter.check(ipKey);
    const emailCheck = limiter.check(emailKey);
    if (!ipCheck.ok || !emailCheck.ok) {
      const secs = Math.max(1, !ipCheck.ok ? ipCheck.retryAfterSecs : (emailCheck as { retryAfterSecs: number }).retryAfterSecs);
      res.setHeader('Retry-After', String(secs));
      throw new TooManyRequestsException(secs);
    }

    const { rows } = await this.db.query<UserRow>(
      `select ${USER_COLUMNS} from users where lower(email) = lower($1) and disabled_at is null`,
      [body.email.trim()],
    );
    const user = rows[0];
    if (!user) {
      // Do comparable work on a miss so timing does not reveal which emails exist.
      await hashPassword(body.password).catch(() => {});
      limiter.recordFailure(ipKey);
      limiter.recordFailure(emailKey);
      throw new UnauthorizedException();
    }

    if (!(await verifyPassword(body.password, user.password_hash))) {
      limiter.recordFailure(ipKey);
      limiter.recordFailure(emailKey);
      throw new UnauthorizedException();
    }

    limiter.clear(ipKey);
    limiter.clear(emailKey);

    const token = newToken();
    const userAgent = req.headers['user-agent'] ?? null;
    await this.db.query(
      'insert into sessions (id, user_id, token_hash, user_agent, expires_at) values ($1, $2, $3, $4, now() + make_interval(days => $5))',
      [newId(), user.id, tokenHash(token), userAgent, this.config.sessionTtlDays],
    );

    issueSessionCookies(res, this.config, token, newToken());
    return userDto(user);
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(SessionGuard, CsrfGuard)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const token = req.cookies?.[SESSION_COOKIE];
    if (typeof token === 'string' && token.length > 0) {
      await this.db.query('delete from sessions where token_hash = $1', [tokenHash(token)]);
    }
    clearSessionCookies(res);
  }

  @Post('accept-invite')
  @HttpCode(HttpStatus.OK)
  async acceptInvite(
    @Body() raw: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<UserDto> {
    const body = parseBody(raw, AcceptInviteBody);

    if (body.password.length < 12) {
      throw new BadRequestException('password must be at least 12 characters');
    }

    const handle = body.handle.trim().toLowerCase();
    if (!HANDLE_RE.test(handle)) {
      throw new BadRequestException('handle must be 3-32 chars of a-z, 0-9, _ or -');
    }

    const email = body.email.trim().toLowerCase();
    if (!email.includes('@')) {
      throw new BadRequestException('invalid email');
    }

    const displayName = body.display_name.trim() === '' ? handle : body.display_name.trim();
    const passwordHash = await hashPassword(body.password);
    const token = newToken();
    const csrf = newToken();
    const codeHash = tokenHash(body.code);

    const user = await withTransaction(this.db, async (tx) => {
      const invite = await tx.query<{ id: string }>(
        `select id from invites
          where code_hash = $1 and consumed_at is null and expires_at > now()`,
        [codeHash],
      );
      const inviteId = invite.rows[0]?.id;
      if (!inviteId) throw new BadRequestException('invalid or expired invite');

      const taken = await tx.query<{ exists: boolean }>(
        'select exists(select 1 from users where lower(email) = lower($1) or lower(handle) = lower($2))',
        [email, handle],
      );
      if (taken.rows[0]?.exists) throw new ConflictException('email or handle already taken');

      const userId = newId();
      const inserted = await tx.query<UserRow>(
        `insert into users (id, email, handle, display_name, password_hash, role)
         values ($1, $2, $3, $4, $5, 'member')
         returning ${USER_COLUMNS}`,
        [userId, email, handle, displayName, passwordHash],
      );

      await tx.query('update invites set consumed_at = now(), consumed_by = $1 where id = $2', [
        userId,
        inviteId,
      ]);

      await tx.query(
        'insert into sessions (id, user_id, token_hash, expires_at) values ($1, $2, $3, now() + make_interval(days => $4))',
        [newId(), userId, tokenHash(token), this.config.sessionTtlDays],
      );
      return inserted.rows[0]!;
    });

    issueSessionCookies(res, this.config, token, csrf);
    return userDto(user);
  }
}
