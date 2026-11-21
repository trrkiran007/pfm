import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRedis, pingRedis, waitForRedisReady } from '../src';

let rd: StartedRedisContainer;
beforeAll(async () => {
  rd = await new RedisContainer('redis:7-alpine').start();
});
afterAll(async () => {
  await rd?.stop();
});

describe('H-5 against a real Redis', () => {
  it('H-5: pingRedis called immediately after createRedis (still connecting) waits for readiness and answers true', async () => {
    const redis = createRedis(rd.getConnectionUrl());
    redis.on('error', () => undefined);
    try {
      expect(redis.status).not.toBe('ready');
      expect(await pingRedis(redis, 5_000)).toBe(true);
      expect(redis.status).toBe('ready');
    } finally {
      redis.disconnect();
    }
  });

  it('H-5: waitForRedisReady resolves true once connected', async () => {
    const redis = createRedis(rd.getConnectionUrl());
    redis.on('error', () => undefined);
    try {
      expect(await waitForRedisReady(redis, 5_000)).toBe(true);
    } finally {
      redis.disconnect();
    }
  });

  it('H-5: an unreachable Redis is reported down within the grace, not after a hang', async () => {
    const redis = createRedis('redis://127.0.0.1:1');
    redis.on('error', () => undefined);
    try {
      const started = Date.now();
      expect(await pingRedis(redis, 300)).toBe(false);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(await waitForRedisReady(redis, 100)).toBe(false);
    } finally {
      redis.disconnect();
    }
  });

  it('H-5: a disconnected client is down immediately', async () => {
    const redis = createRedis(rd.getConnectionUrl());
    redis.on('error', () => undefined);
    await waitForRedisReady(redis, 5_000);
    redis.disconnect();
    expect(await pingRedis(redis, 5_000)).toBe(false);
  });
});
