//! In-process fixed-window rate limiting for login attempts.
//!
//! This is single-node state. If the API is ever scaled beyond one replica,
//! replace it with a shared store (Redis) — otherwise each replica enforces its
//! own window independently.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

struct Bucket {
    count: u32,
    reset_at: Instant,
}

pub struct RateLimiter {
    inner: Mutex<HashMap<String, Bucket>>,
    max: u32,
    window: Duration,
}

impl RateLimiter {
    pub fn new(max: u32, window: Duration) -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
            max,
            window,
        }
    }

    /// `Err(remaining)` when the key is currently blocked.
    pub fn check(&self, key: &str) -> Result<(), Duration> {
        let now = Instant::now();
        let map = self.inner.lock().unwrap();
        if let Some(bucket) = map.get(key) {
            if bucket.reset_at > now && bucket.count >= self.max {
                return Err(bucket.reset_at - now);
            }
        }
        Ok(())
    }

    pub fn record_failure(&self, key: &str) {
        let now = Instant::now();
        let mut map = self.inner.lock().unwrap();

        // Opportunistic cleanup keeps the map bounded under key-spraying.
        if map.len() > 100_000 {
            map.retain(|_, bucket| bucket.reset_at > now);
        }

        let bucket = map.entry(key.to_string()).or_insert(Bucket {
            count: 0,
            reset_at: now + self.window,
        });
        if bucket.reset_at <= now {
            bucket.count = 0;
            bucket.reset_at = now + self.window;
        }
        bucket.count += 1;
    }

    pub fn clear(&self, key: &str) {
        self.inner.lock().unwrap().remove(key);
    }
}

pub fn login_limiter() -> &'static RateLimiter {
    static LIMITER: OnceLock<RateLimiter> = OnceLock::new();
    LIMITER.get_or_init(|| RateLimiter::new(10, Duration::from_secs(900)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_after_max_failures() {
        let rl = RateLimiter::new(3, Duration::from_secs(60));
        assert!(rl.check("k").is_ok());
        for _ in 0..3 {
            rl.record_failure("k");
        }
        assert!(rl.check("k").is_err());
        rl.clear("k");
        assert!(rl.check("k").is_ok());
    }

    #[test]
    fn window_expiry_unblocks() {
        let rl = RateLimiter::new(1, Duration::from_millis(30));
        rl.record_failure("k");
        assert!(rl.check("k").is_err());
        std::thread::sleep(Duration::from_millis(50));
        assert!(rl.check("k").is_ok());
    }
}
