import { Redis } from 'ioredis';

export { Redis };

/** Shared ioredis client for rate limits, holds cache, readiness. BullMQ creates its own connections. */
export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: false });
}

export async function pingRedis(redis: Redis): Promise<boolean> {
  try {
    return (await redis.ping()) === 'PONG';
  } catch {
    return false;
  }
}
