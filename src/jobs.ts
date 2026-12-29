// Durable job queue in Postgres, drained with `FOR UPDATE SKIP LOCKED`.
//
// A job is *claimed* (short transaction) then processed *outside* the
// transaction, so a long image decode never holds a row lock. Failures retry
// with capped exponential backoff until `max_attempts`.

import type { Pool } from './database/db.ts';
import { derive, VARIANTS } from './image.ts';
import { log } from './log.ts';
import type { Storage } from './storage.ts';
import { derivativeKey, originalKey } from './storage.ts';
import { unhex } from './util.ts';

export const DERIVE = 'derive';
export const REPLICATE = 'replicate';
export const GC_BLOB = 'gc_blob';

interface JobRow {
  id: string;
  kind: string;
  payload: { sha256?: unknown };
  attempts: number;
  max_attempts: number;
}

export interface JobContext {
  db: Pool;
  storage: Storage;
}

export async function enqueue(pool: Pool, kind: string, shaHex: string): Promise<void> {
  await pool.query('insert into jobs (kind, payload) values ($1, $2)', [kind, { sha256: shaHex }]);
}

/**
 * Enqueue unless an identical job is already queued/running (blobs are shared,
 * so two uploads of the same bytes must not derive twice).
 */
export async function enqueueOnce(pool: Pool, kind: string, shaHex: string): Promise<void> {
  const { rows } = await pool.query<{ exists: boolean }>(
    `select exists(
       select 1 from jobs
        where kind = $1 and status in ('queued','running') and payload->>'sha256' = $2)`,
    [kind, shaHex],
  );
  if (!rows[0]?.exists) await enqueue(pool, kind, shaHex);
}

/** Claims and processes at most one job. Returns whether work was done. */
export async function processOnce(ctx: JobContext): Promise<boolean> {
  const worker = `pid:${process.pid}`;

  // Reaper: a worker that died mid-job leaves it `running` forever otherwise.
  // The claim is short-lived and processing is idempotent, so requeueing after
  // a generous timeout is safe.
  await ctx.db.query(
    `update jobs
        set status='queued', locked_at=null, locked_by=null
      where status='running' and locked_at < now() - interval '5 minutes'`,
  );

  const claimed = await ctx.db.query<JobRow>(
    `with claimed as (
       select id from jobs
        where status = 'queued' and run_after <= now()
        order by id
        for update skip locked
        limit 1
     )
     update jobs
        set status = 'running', locked_at = now(), locked_by = $1, attempts = jobs.attempts + 1
       from claimed
      where jobs.id = claimed.id
      returning jobs.id, jobs.kind, jobs.payload, jobs.attempts, jobs.max_attempts`,
    [worker],
  );
  const job = claimed.rows[0];
  if (!job) return false;

  try {
    switch (job.kind) {
      case DERIVE:
        await handleDerive(ctx, job.payload);
        break;
      case REPLICATE:
        await handleReplicate(ctx, job.payload);
        break;
      case GC_BLOB:
        await handleGc(ctx, job.payload);
        break;
      default:
        throw new Error(`unknown job kind: ${job.kind}`);
    }
    await ctx.db.query(
      "update jobs set status='done', finished_at=now(), last_error=null where id=$1",
      [job.id],
    );
  } catch (e) {
    const giveUp = job.attempts >= job.max_attempts;
    const message = e instanceof Error ? e.message : String(e);
    log.warn({ job: job.id, kind: job.kind, giveUp, error: message }, 'job failed');
    if (giveUp) {
      await ctx.db.query(
        "update jobs set status='failed', last_error=$2, finished_at=now() where id=$1",
        [job.id, message],
      );
    } else {
      await ctx.db.query(
        `update jobs set status='queued', last_error=$2,
                run_after = now() + make_interval(secs => $3)
          where id=$1`,
        [job.id, message, backoffSecs(job.attempts)],
      );
    }
  }
  return true;
}

export function backoffSecs(attempts: number): number {
  const clamped = Math.min(Math.max(attempts, 1), 8);
  return Math.min(2 ** clamped, 3600);
}

function shaFrom(payload: { sha256?: unknown }): { shaHex: string; shaBytes: Buffer } {
  const shaHex = payload?.sha256;
  if (typeof shaHex !== 'string') throw new Error('job payload missing sha256');
  const shaBytes = unhex(shaHex);
  if (!shaBytes) throw new Error('bad sha256 hex');
  return { shaHex, shaBytes };
}

async function handleDerive(ctx: JobContext, payload: { sha256?: unknown }): Promise<void> {
  const { shaHex, shaBytes } = shaFrom(payload);
  const original = await ctx.storage.getPrimary(originalKey(shaHex));

  for (const variant of VARIANTS) {
    const derived = await derive(original, variant);
    await ctx.storage.putPrimary(derivativeKey(shaHex, variant), derived.bytes);
    await ctx.db.query(
      `insert into blob_derivatives (blob_sha256, variant, format, byte_size, width, height)
       values ($1, $2, 'webp', $3, $4, $5)
       on conflict (blob_sha256, variant) do update
         set byte_size = excluded.byte_size, width = excluded.width, height = excluded.height`,
      [shaBytes, variant, derived.bytes.length, derived.width, derived.height],
    );
  }

  await ctx.db.query(
    "update photos set status='ready' where blob_sha256=$1 and status='processing'",
    [shaBytes],
  );
}

async function handleReplicate(ctx: JobContext, payload: { sha256?: unknown }): Promise<void> {
  const { shaHex, shaBytes } = shaFrom(payload);
  const key = originalKey(shaHex);
  const original = await ctx.storage.getPrimary(key);
  await ctx.storage.replicate(key, original);
  await ctx.db.query(
    "update blobs set replication_status='replicated', replicated_at=now() where sha256=$1",
    [shaBytes],
  );
}

async function handleGc(ctx: JobContext, payload: { sha256?: unknown }): Promise<void> {
  const { shaHex, shaBytes } = shaFrom(payload);

  const { rows } = await ctx.db.query<{ ref_count: number }>(
    'select ref_count from blobs where sha256=$1',
    [shaBytes],
  );
  const refCount = rows[0]?.ref_count;
  if (refCount === undefined || refCount > 0) return; // gone, or re-referenced before GC ran

  for (const variant of VARIANTS) {
    await ctx.storage.deletePrimary(derivativeKey(shaHex, variant)).catch(() => {});
  }
  await ctx.storage.deletePrimary(originalKey(shaHex)).catch(() => {});
  await ctx.storage.deleteReplica(originalKey(shaHex)).catch(() => {});

  await ctx.db.query('delete from blobs where sha256=$1 and ref_count=0', [shaBytes]);
}
