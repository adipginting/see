// In-process fixed-window rate limiting for login attempts.
//
// This is single-node state. If the API is ever scaled beyond one replica,
// replace it with a shared store (Redis) — otherwise each replica enforces its
// own window independently.

interface Bucket {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly max: number;
  private readonly windowMs: number;

  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }

  /** `Err(remaining seconds)` when the key is currently blocked. */
  check(key: string): { ok: true } | { ok: false; retryAfterSecs: number } {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (bucket && bucket.resetAt > now && bucket.count >= this.max) {
      return { ok: false, retryAfterSecs: Math.ceil((bucket.resetAt - now) / 1000) };
    }
    return { ok: true };
  }

  recordFailure(key: string): void {
    const now = Date.now();

    // Opportunistic cleanup keeps the map bounded under key-spraying.
    if (this.buckets.size > 100_000) {
      for (const [k, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(k);
    }

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.resetAt <= now) {
      bucket.count = 0;
      bucket.resetAt = now + this.windowMs;
    }
    bucket.count += 1;
  }

  clear(key: string): void {
    this.buckets.delete(key);
  }
}

let limiter: RateLimiter | null = null;

/** Shared login limiter: 10 failures per 15 minutes. */
export function loginLimiter(): RateLimiter {
  limiter ??= new RateLimiter(10, 15 * 60 * 1000);
  return limiter;
}
