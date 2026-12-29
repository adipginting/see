import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { tokenHash } from '../auth.ts';
import { SESSION_COOKIE, CSRF_COOKIE } from './session.ts';
import { DATABASE_POOL, type Pool } from '../database/db.ts';
import type { UserRow } from './types.ts';

/** Session UserRow attached to the request by SessionGuard. */
interface AuthedRequest extends Request {
  user?: UserRow;
}

/** Resolve the `see_session` cookie to a user row, or throw 401. */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(@Inject(DATABASE_POOL) private readonly db: Pool) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const token = req.cookies?.[SESSION_COOKIE];
    if (typeof token !== 'string' || token.length === 0) throw new UnauthorizedException();

    const { rows } = await this.db.query<UserRow>(
      `select u.id, u.email, u.handle, u.display_name, u.password_hash, u.role, u.created_at
         from sessions s
         join users u on u.id = s.user_id
        where s.token_hash = $1 and s.expires_at > now() and u.disabled_at is null`,
      [tokenHash(token)],
    );
    const user = rows[0];
    if (!user) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

/** Double-submit CSRF: `see_csrf` cookie must equal the `X-CSRF` header. */
@Injectable()
export class CsrfGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request>();
    const cookie = req.cookies?.[CSRF_COOKIE];
    const header = req.headers['x-csrf'];
    if (typeof cookie === 'string' && cookie.length > 0 && typeof header === 'string' && cookie === header) {
      return true;
    }
    throw new ForbiddenException();
  }
}

/** Admin-only: the session user's role is `admin`. */
@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (req.user?.role !== 'admin') throw new ForbiddenException();
    return true;
  }
}

/** The session user (requires SessionGuard). */
export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): UserRow => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.user) throw new UnauthorizedException();
  return req.user;
});
