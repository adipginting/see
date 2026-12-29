import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { log } from '../log.ts';

export type Pool = pg.Pool;

/** DI token for the Postgres pool. */
export const DATABASE_POOL = Symbol('DATABASE_POOL');

export async function connect(databaseUrl: string, max = 10): Promise<Pool> {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max,
    connectionTimeoutMillis: 5000,
  });
  // An idle client erroring (e.g. DB restart) must not crash the process.
  pool.on('error', (err) => log.error({ err }, 'postgres pool error'));
  // Fail fast on start-up instead of at the first request.
  await pool.query('select 1').catch((err) => {
    throw new Error(`connecting to Postgres: ${(err as Error).message}`);
  });
  return pool;
}

/** 0x5ee05ee0 — same advisory-lock key as the previous backend. */
const LOCK_KEY = 0x5ee05ee0;

/** Walk up from this file until `migrations/` is found (tsx vs dist layouts). */
function migrationsDir(): string {
  let dir = import.meta.dirname;
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'migrations');
    if (existsSync(candidate)) return candidate;
    dir = join(dir, '..');
  }
  return join(import.meta.dirname, '..', 'migrations');
}

/**
 * Migrations run under a session advisory lock so that a rolling restart of
 * api + worker never races. Single writer, idempotent. Applied files are
 * recorded in `schema_migrations`.
 */
export async function migrate(pool: Pool): Promise<void> {
  const files = (await readdir(migrationsDir())).filter((f) => f.endsWith('.sql')).sort();
  const client = await pool.connect();
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_KEY]);
    try {
      await client.query(
        'create table if not exists schema_migrations (version text primary key, applied_at timestamptz not null default now())',
      );
      const { rows } = await client.query<{ version: string }>('select version from schema_migrations');
      const applied = new Set(rows.map((r) => r.version));
      for (const file of files) {
        if (applied.has(file)) continue;
        const sql = await readFile(join(migrationsDir(), file), 'utf8');
        await client.query('begin');
        try {
          await client.query(sql);
          await client.query('insert into schema_migrations (version) values ($1)', [file]);
          await client.query('commit');
          log.info({ migration: file }, 'migration applied');
        } catch (err) {
          await client.query('rollback');
          throw err;
        }
      }
    } finally {
      await client.query('select pg_advisory_unlock($1)', [LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

export async function ping(pool: Pool): Promise<void> {
  await pool.query('select 1');
}

export async function withTransaction<T>(pool: Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
