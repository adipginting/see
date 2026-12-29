// CLI entry: `see api` | `see worker` | `see admin create-user|invite`

import { parseArgs } from 'node:util';
import { hashPassword, newToken, tokenHash } from './auth.ts';
import { loadConfig, parseBind, type Config } from './config.ts';
import { connect, migrate, type Pool } from './database/db.ts';
import { newId } from './ids.ts';
import { processOnce } from './jobs.ts';
import { log } from './log.ts';
import { Storage } from './storage.ts';

async function setup(): Promise<{ config: Config; db: Pool; storage: Storage }> {
  const config = loadConfig();
  const db = await connect(config.databaseUrl);
  await migrate(db);
  const storage = await Storage.create(config.mediaRoot, config.r2);
  return { config, db, storage };
}

async function runApi(): Promise<void> {
  const { config, db, storage } = await setup();
  log.info({ replica: storage.replicaEnabled }, 'storage configured');

  // Loaded lazily so the admin/worker paths do not pull in Nest.
  const { createApp } = await import('./bootstrap.ts');
  const app = await createApp({ config, pool: db, storage });
  const { host, port } = parseBind(config.bind);
  await app.listen(port, host);
  log.info({ addr: `${host}:${port}` }, 'api listening');
}

async function runWorker(): Promise<void> {
  const { db, storage } = await setup();
  log.info({ replica: storage.replicaEnabled }, 'worker started');

  let stopping = false;
  process.on('SIGTERM', () => (stopping = true));
  process.on('SIGINT', () => (stopping = true));

  // Poll the durable queue. Crash-safe: a job left `running` by a killed worker
  // is re-queued by the stale-lock sweep inside processOnce.
  while (!stopping) {
    try {
      const did = await processOnce({ db, storage });
      if (!did) await sleep(500);
    } catch (e) {
      log.error({ err: e }, 'worker loop error');
      await sleep(500);
    }
  }
  log.info('worker shutting down');
  await db.end();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function runAdmin(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { config, db } = await setup();

  if (sub === 'create-user') {
    const { values } = parseArgs({
      args: rest,
      options: {
        email: { type: 'string' },
        handle: { type: 'string' },
        'display-name': { type: 'string', default: '' },
        password: { type: 'string' },
        role: { type: 'string', default: 'admin' },
      },
    });
    if (!values.email || !values.handle) {
      throw new Error(
        'usage: see admin create-user --email <email> --handle <handle> [--display-name <name>] [--password <pw>] [--role admin|member]',
      );
    }
    const role = values.role ?? 'admin';
    if (role !== 'admin' && role !== 'member') throw new Error("role must be 'admin' or 'member'");

    const email = values.email.trim().toLowerCase();
    const handle = values.handle.trim().toLowerCase();
    const displayName = (values['display-name'] ?? '').trim() === '' ? handle : values['display-name']!.trim();
    const generated = !values.password;
    const password = values.password ?? newToken();

    try {
      await db.query(
        `insert into users (id, email, handle, display_name, password_hash, role)
         values ($1, $2, $3, $4, $5, $6)`,
        [newId(), email, handle, displayName, await hashPassword(password), role],
      );
    } catch (e) {
      throw new Error(`inserting user (email/handle may already exist): ${(e as Error).message}`);
    }

    console.log(`created ${role}: ${email} (@${handle})`);
    if (generated) console.log(`generated password: ${password}`);
    await db.end();
    return;
  }

  if (sub === 'invite') {
    const admin = await db.query<{ id: string }>(
      "select id from users where role = 'admin' and disabled_at is null order by created_at limit 1",
    );
    const adminId = admin.rows[0]?.id;
    if (!adminId) throw new Error('no admin user yet; run `see admin create-user` first');

    const code = newToken();
    const { rows } = await db.query<{ expires_at: Date }>(
      `insert into invites (id, code_hash, created_by, expires_at)
       values ($1, $2, $3, now() + make_interval(hours => $4))
       returning expires_at`,
      [newId(), tokenHash(code), adminId, config.inviteTtlHours],
    );
    console.log(`invite code: ${code}`);
    console.log(`expires at:  ${rows[0]!.expires_at.toISOString()}`);
    await db.end();
    return;
  }

  throw new Error('usage: see admin <create-user|invite>');
}

export async function main(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'api':
      await runApi();
      return;
    case 'worker':
      await runWorker();
      return;
    case 'admin':
      await runAdmin(rest);
      return;
    default:
      console.error('usage: see <api|worker|admin>');
      process.exit(2);
  }
}
