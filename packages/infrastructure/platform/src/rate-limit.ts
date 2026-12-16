import type { Redis } from 'ioredis';

/** Fixed-window rate limiter (NFR-07). `hit` returns whether the request is allowed. */
export interface RateLimiter {
  hit(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<{ allowed: boolean; remaining: number; resetSeconds: number }>;
}

/** I7 slice 4 fix (R28 M4): a limiter that can look at a key's count in the current window without adding to it. */
export interface PeekableRateLimiter extends RateLimiter {
  peek(key: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean }>;
}

export class RedisRateLimiter implements PeekableRateLimiter {
  constructor(private readonly redis: Redis) {}

  async peek(key: string, limit: number, windowSeconds: number) {
    try {
      const n = Number((await this.redis.get(`rl:${key}:${Math.floor(Date.now() / 1000 / windowSeconds)}`)) ?? 0);
      return { allowed: n < limit };
    } catch {
      return { allowed: true };
    }
  }

  async hit(key: string, limit: number, windowSeconds: number) {
    const k = `rl:${key}:${Math.floor(Date.now() / 1000 / windowSeconds)}`;
    try {
      const n = await this.redis.incr(k);
      if (n === 1) await this.redis.expire(k, windowSeconds);
      return { allowed: n <= limit, remaining: Math.max(0, limit - n), resetSeconds: windowSeconds };
    } catch {
      // Fail open on Redis outage: auth endpoints keep working; OTP limits are enforced in the DB anyway.
      return { allowed: true, remaining: limit, resetSeconds: windowSeconds };
    }
  }
}

/** The most buckets the in-memory limiter keeps (NFR-07); beyond it the least recently hit ones are evicted. */
export const IN_MEMORY_RATE_LIMIT_MAX_KEYS = 10_000;

/**
 * A fixed-window limiter in one process (development, tests, and the API's lookup limits until Redis backs them). I5 slice 4 fix
 * (OQ-143): memory is bounded by evicting the least recently hit buckets, never by clearing them all, so a flood of distinct keys
 * (forged webhook sources) cannot reset the count of the key under attack.
 */
export class InMemoryRateLimiter implements PeekableRateLimiter {
  private readonly buckets = new Map<string, number>();

  async peek(key: string, limit: number, windowSeconds: number) {
    return { allowed: (this.buckets.get(`${key}:${Math.floor(Date.now() / 1000 / windowSeconds)}`) ?? 0) < limit };
  }

  /** The buckets held now (bounded by IN_MEMORY_RATE_LIMIT_MAX_KEYS). */
  get size(): number {
    return this.buckets.size;
  }

  async hit(key: string, limit: number, windowSeconds: number) {
    const k = `${key}:${Math.floor(Date.now() / 1000 / windowSeconds)}`;
    const n = (this.buckets.get(k) ?? 0) + 1;
    // Re-inserted, so the Map's order is the order of the last hit and the first entries are the least recently hit.
    this.buckets.delete(k);
    this.buckets.set(k, n);
    while (this.buckets.size > IN_MEMORY_RATE_LIMIT_MAX_KEYS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    return { allowed: n <= limit, remaining: Math.max(0, limit - n), resetSeconds: windowSeconds };
  }
}
