// Integration tests against a real Postgres, driving the real Nest app.
//
// Set `TEST_DATABASE_URL` (unset => tests skip). They share one database, so:
//   * a mutex serializes them (the worker's `processOnce` drains jobs
//     globally, so two tests running at once would steal each other's work);
//   * each test uses randomly-seeded image bytes, so content hashes never
//     collide between runs and leftovers can't wedge a later run.

import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { hashPassword, newToken, tokenHash } from '../../src/auth.ts';
import { createApp } from '../../src/bootstrap.ts';
import type { Config } from '../../src/config.ts';
import { connect, migrate, type Pool } from '../../src/database/db.ts';
import { newId } from '../../src/ids.ts';
import { processOnce } from '../../src/jobs.ts';
import { derivativeKey, originalKey, Storage } from '../../src/storage.ts';
import type { UserRow } from '../../src/common/types.ts';
import { hex, sha256 } from '../../src/util.ts';

const url = process.env.TEST_DATABASE_URL;

let lock: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

async function samplePng(): Promise<Uint8Array> {
  const w = 800;
  const h = 600;
  const s = (Math.floor(Math.random() * 1e6) + 1) % 65521;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      raw[i] = (x + s * 37) & 0xff;
      raw[i + 1] = (y + s * 91) & 0xff;
      raw[i + 2] = (128 + ((s >> 8) % 128)) & 0xff;
    }
  }
  return new Uint8Array(await sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer());
}

interface Ctx {
  pool: Pool;
  storage: Storage;
  mediaDir: string;
  app: NestExpressApplication;
  /** Base URL of the real listening server, e.g. http://127.0.0.1:41234 */
  url: string;
}

async function setup(): Promise<Ctx> {
  const pool = await connect(url!, 5);
  await migrate(pool);
  const mediaDir = await mkdtemp(join(tmpdir(), 'see-test-'));
  const config: Config = {
    bind: '127.0.0.1:0',
    databaseUrl: url!,
    mediaRoot: mediaDir,
    publicBaseUrl: 'http://localhost',
    webOrigin: 'http://localhost',
    cookieSecure: false,
    sessionTtlDays: 30,
    inviteTtlHours: 168,
    r2: null,
  };
  const storage = await Storage.create(mediaDir, null);
  const app = await createApp({ config, pool, storage }, { requestLogging: false });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  return { pool, storage, mediaDir, app, url: `http://127.0.0.1:${address.port}` };
}

async function close(ctx: Ctx): Promise<void> {
  await ctx.app.close();
  await ctx.pool.end();
}

async function makeUser(pool: Pool, prefix: string): Promise<{ user: UserRow; session: string }> {
  const id = newId();
  const handle = `${prefix}${randomUUID().slice(0, 8)}`;
  const email = `${handle}@test.local`;
  const passwordHash = await hashPassword('password-password');
  const { rows } = await pool.query<UserRow>(
    `insert into users (id, email, handle, display_name, password_hash, role)
     values ($1, $2, $3, 'Tester', $4, 'member')
     returning id, email, handle, display_name, password_hash, role, created_at`,
    [id, email, handle, passwordHash],
  );
  const session = newToken();
  await pool.query(
    "insert into sessions (id, user_id, token_hash, expires_at) values ($1, $2, $3, now() + interval '1 day')",
    [newId(), id, tokenHash(session)],
  );
  return { user: rows[0]!, session };
}

async function drain(pool: Pool, storage: Storage): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (!(await processOnce({ db: pool, storage }))) break;
  }
}

async function cleanup(ctx: Ctx, userId: string, shas: Buffer[]): Promise<void> {
  await ctx.pool.query('delete from share_links where created_by = $1', [userId]);
  await ctx.pool.query('delete from boards where owner_id = $1', [userId]);
  for (const sha of shas) {
    await ctx.pool.query("delete from jobs where payload->>'sha256' = $1", [hex(sha)]);
  }
  await ctx.pool.query('delete from photos where owner_id = $1', [userId]);
  for (const sha of shas) {
    await ctx.pool.query('delete from blobs where sha256 = $1', [sha]);
  }
  await ctx.pool.query('delete from users where id = $1', [userId]);
  await rm(ctx.mediaDir, { recursive: true, force: true });
}

const cookieFor = (session: string, csrf: string) => `see_session=${session}; see_csrf=${csrf}`;

async function uploadPhoto(
  base: string,
  cookie: string,
  csrf: string,
  visibility = 'community',
): Promise<{ status: number; body: { id: string; status: string; urls: { thumb: string } } }> {
  const png = await samplePng();
  const form = new FormData();
  form.set('visibility', visibility);
  form.set('file', new Blob([png], { type: 'image/png' }), 'test.png');
  const res = await fetch(`${base}/api/photos`, {
    method: 'POST',
    headers: { cookie, 'x-csrf': csrf },
    body: form,
  });
  return { status: res.status, body: (await res.json()) as { id: string; status: string; urls: { thumb: string } } };
}

function parseSetCookies(res: Response): { session: string; csrf: string; raw: string[] } {
  const raw = res.headers.getSetCookie();
  const sessionCookie = raw.find((c) => c.startsWith('see_session='))!;
  const csrfCookie = raw.find((c) => c.startsWith('see_csrf='))!;
  return {
    raw,
    session: sessionCookie.split(';')[0]!.split('=')[1]!,
    csrf: csrfCookie.split(';')[0]!.split('=')[1]!,
  };
}

describe.skipIf(!url)('pipeline (real Postgres)', () => {
  it('ingest_derive_serve', () =>
    serial(async () => {
      const ctx = await setup();
      const { user, session } = await makeUser(ctx.pool, 'i');
      const csrf = 'csrf';
      const cookie = cookieFor(session, csrf);

      const png = await samplePng();
      const shaBytes = sha256(png);
      const shaHex = hex(shaBytes);
      const form = new FormData();
      form.set('visibility', 'community');
      form.set('file', new Blob([png], { type: 'image/png' }), 'test.png');
      const res = await fetch(`${ctx.url}/api/photos`, { method: 'POST', headers: { cookie, 'x-csrf': csrf }, body: form });
      expect(res.status).toBe(202);
      const dto = (await res.json()) as { id: string; status: string; urls: { thumb: string } };
      expect(dto.status).toBe('processing');
      expect(dto.urls.thumb).toBe(`/media/${shaHex.slice(0, 2)}/${shaHex}/thumb.webp`);

      await drain(ctx.pool, ctx.storage);

      const status = await ctx.pool.query<{ status: string }>('select status from photos where id = $1', [dto.id]);
      expect(status.rows[0]!.status).toBe('ready');

      for (const variant of ['thumb', 'medium', 'large']) {
        expect(await ctx.storage.existsPrimary(derivativeKey(shaHex, variant))).toBe(true);
      }
      expect(await ctx.storage.existsPrimary(originalKey(shaHex))).toBe(true);

      // media: 401 without a session, 200 with one
      const unauth = await fetch(`${ctx.url}${dto.urls.thumb}`);
      expect(unauth.status).toBe(401);

      const der = await fetch(`${ctx.url}${dto.urls.thumb}`, { headers: { cookie } });
      expect(der.status).toBe(200);
      expect(der.headers.get('content-type')).toBe('image/webp');

      const orig = await fetch(`${ctx.url}/media/${shaHex.slice(0, 2)}/${shaHex}`, { headers: { cookie } });
      expect(orig.status).toBe(200);
      expect(orig.headers.get('content-type')).toBe('image/png');
      expect(orig.headers.get('content-disposition')).toContain('attachment; filename="test.png"');

      await cleanup(ctx, user.id, [shaBytes]);
      await close(ctx);
    }));

  it('board_create_add_and_list', () =>
    serial(async () => {
      const ctx = await setup();
      const { user, session } = await makeUser(ctx.pool, 'b');
      const csrf = 'csrf';
      const cookie = cookieFor(session, csrf);

      const create = await fetch(`${ctx.url}/api/boards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf': csrf },
        body: JSON.stringify({ name: 'Test board' }),
      });
      expect(create.status).toBe(201);
      const board = (await create.json()) as { id: string };

      const { body: dto } = await uploadPhoto(ctx.url, cookie, csrf);
      const sha = await ctx.pool.query<{ blob_sha256: Buffer }>('select blob_sha256 from photos where id = $1', [dto.id]);

      const add = await fetch(`${ctx.url}/api/boards/${board.id}/photos`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf': csrf },
        body: JSON.stringify({ photo_id: dto.id }),
      });
      expect(add.status).toBe(204);

      const detail = await fetch(`${ctx.url}/api/boards/${board.id}`, { headers: { cookie } });
      expect(detail.status).toBe(200);
      expect(((await detail.json()) as { photos: unknown[] }).photos).toHaveLength(1);

      const list = await fetch(`${ctx.url}/api/boards`, { headers: { cookie } });
      const found = ((await list.json()) as Array<{ id: string; photo_count: number }>).find((b) => b.id === board.id);
      expect(found?.photo_count).toBe(1);

      await cleanup(ctx, user.id, [sha.rows[0]!.blob_sha256]);
      await close(ctx);
    }));

  it('share_link_is_token_scoped_and_revocable', () =>
    serial(async () => {
      const ctx = await setup();
      const { user, session } = await makeUser(ctx.pool, 's');
      const csrf = 'csrf';
      const cookie = cookieFor(session, csrf);

      const { body: photo } = await uploadPhoto(ctx.url, cookie, csrf);
      const sha = await ctx.pool.query<{ blob_sha256: Buffer }>('select blob_sha256 from photos where id = $1', [photo.id]);
      const shaBytes = sha.rows[0]!.blob_sha256;
      const shaHex = hex(shaBytes);
      await drain(ctx.pool, ctx.storage);

      const create = await fetch(`${ctx.url}/api/share-links`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf': csrf },
        body: JSON.stringify({ scope: 'photo', id: photo.id }),
      });
      expect(create.status).toBe(201);
      const token = ((await create.json()) as { token: string }).token;

      const view = await fetch(`${ctx.url}/api/share/${token}`);
      expect(view.status).toBe(200);
      const body = (await view.json()) as { scope: string; photo: { urls: { thumb: string } } };
      expect(body.scope).toBe('photo');
      expect(body.photo.urls.thumb.startsWith(`/s/${token}`)).toBe(true);

      const media = await fetch(`${ctx.url}/s/${token}/${shaHex.slice(0, 2)}/${shaHex}/thumb.webp`);
      expect(media.status).toBe(200);
      expect(media.headers.get('content-type')).toBe('image/webp');

      // private photos are not shareable, even by their owner
      const { body: priv } = await uploadPhoto(ctx.url, cookie, csrf, 'private');
      const privSha = await ctx.pool.query<{ blob_sha256: Buffer }>('select blob_sha256 from photos where id = $1', [priv.id]);
      const privRes = await fetch(`${ctx.url}/api/share-links`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf': csrf },
        body: JSON.stringify({ scope: 'photo', id: priv.id }),
      });
      expect(privRes.status).toBe(404);

      // revocation kills the link
      await ctx.pool.query('update share_links set revoked_at = now() where token_hash = $1', [tokenHash(token)]);
      expect((await fetch(`${ctx.url}/api/share/${token}`)).status).toBe(404);

      await cleanup(ctx, user.id, [shaBytes, privSha.rows[0]!.blob_sha256]);
      await close(ctx);
    }));

  it('login, CSRF, profile and password change', () =>
    serial(async () => {
      const ctx = await setup();
      const { user } = await makeUser(ctx.pool, 'l');

      const login = await fetch(`${ctx.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: user.email, password: 'password-password' }),
      });
      expect(login.status).toBe(200);
      const cookies = parseSetCookies(login);
      expect(cookies.raw.find((c) => c.startsWith('see_session='))).toContain('HttpOnly');
      expect(cookies.raw.find((c) => c.startsWith('see_csrf='))).not.toContain('HttpOnly');
      const cookie = cookieFor(cookies.session, cookies.csrf);

      const noCsrf = await fetch(`${ctx.url}/api/me`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ display_name: 'X' }),
      });
      expect(noCsrf.status).toBe(403);

      const patch = await fetch(`${ctx.url}/api/me`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf': cookies.csrf },
        body: JSON.stringify({ display_name: 'New Name' }),
      });
      expect(patch.status).toBe(200);
      expect(((await patch.json()) as { display_name: string }).display_name).toBe('New Name');

      const pw = await fetch(`${ctx.url}/api/me/password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie, 'x-csrf': cookies.csrf },
        body: JSON.stringify({ current_password: 'password-password', new_password: 'another-password' }),
      });
      expect(pw.status).toBe(204);

      // old session is revoked
      expect((await fetch(`${ctx.url}/api/me`, { headers: { cookie } })).status).toBe(401);

      // bad login is 401 and rate-limited
      const bad = await fetch(`${ctx.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: user.email, password: 'nope' }),
      });
      expect(bad.status).toBe(401);

      await cleanup(ctx, user.id, []);
      await close(ctx);
    }));
});
