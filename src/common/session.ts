// Opaque cookie sessions plus double-submit CSRF.
//
// The session cookie is HttpOnly; the CSRF cookie is deliberately readable by
// the SPA, which echoes it in the `X-CSRF` header. A cross-site attacker can do
// neither read the cookie (same-origin policy) nor set the custom header
// (preflight), so a match is good evidence the request is same-origin.

import type { CookieOptions, Response } from 'express';
import type { Config } from '../config.ts';

export const SESSION_COOKIE = 'see_session';
export const CSRF_COOKIE = 'see_csrf';

function baseCookie(cfg: Config, httpOnly: boolean): CookieOptions {
  return {
    httpOnly,
    sameSite: 'lax',
    secure: cfg.cookieSecure,
    path: '/',
    maxAge: cfg.sessionTtlDays * 86400 * 1000,
  };
}

/** Set the session + CSRF cookies for a freshly issued session. */
export function issueSessionCookies(res: Response, cfg: Config, token: string, csrf: string): void {
  res.cookie(SESSION_COOKIE, token, baseCookie(cfg, true));
  res.cookie(CSRF_COOKIE, csrf, baseCookie(cfg, false));
}

/** Clear both cookies. */
export function clearSessionCookies(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.clearCookie(CSRF_COOKIE, { path: '/' });
}
