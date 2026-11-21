import type { Redis } from 'ioredis';

/** Fixed-window rate limiter (NFR-07). `hit` returns whether the request is allowed. */
export interface RateLimiter {
  hit(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<{ allowed: boolean; remaining: number; resetSeconds: number }>;
}

export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}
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

export class InMemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, number>();
  async hit(key: string, limit: number, windowSeconds: number) {
    const k = `${key}:${Math.floor(Date.now() / 1000 / windowSeconds)}`;
    const n = (this.buckets.get(k) ?? 0) + 1;
    this.buckets.set(k, n);
    if (this.buckets.size > 10_000) this.buckets.clear();
    return { allowed: n <= limit, remaining: Math.max(0, limit - n), resetSeconds: windowSeconds };
  }
}
