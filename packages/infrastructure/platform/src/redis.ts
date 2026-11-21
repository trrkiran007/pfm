import { Redis } from 'ioredis';

export { Redis };

/** Shared ioredis client for rate limits, holds cache, readiness. BullMQ creates its own connections. */
export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: false });
}

/**
 * H-5: wait until the client is ready (or the timeout passes). Returns whether it became ready.
 * Used at startup so the first readiness probes do not report Redis down while it is still connecting.
 */
export function waitForRedisReady(redis: Redis, timeoutMs: number): Promise<boolean> {
  if (redis.status === 'ready') return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ready: boolean) => {
      clearTimeout(timer);
      redis.off('ready', onReady);
      resolve(ready);
    };
    const onReady = () => done(true);
    const timer = setTimeout(() => done(redis.status === 'ready'), timeoutMs);
    redis.once('ready', onReady);
  });
}

/** Readiness probe. While the client is (re)connecting, waits up to `graceMs` before answering. */
export async function pingRedis(redis: Redis, graceMs = 500): Promise<boolean> {
  try {
    if (redis.status !== 'ready') {
      if (!['connecting', 'connect', 'reconnecting', 'wait'].includes(redis.status)) return false;
      if (!(await waitForRedisReady(redis, graceMs))) return false;
    }
    return (await redis.ping()) === 'PONG';
  } catch {
    return false;
  }
}
