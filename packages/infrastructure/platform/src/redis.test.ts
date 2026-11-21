import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import { describe, expect, it, vi } from 'vitest';
import { pingRedis, waitForRedisReady } from './redis';

/** A stand-in for the ioredis client: a status string, ready/error events and ping(). */
class FakeRedis extends EventEmitter {
  constructor(
    public status: string,
    private readonly pong: () => Promise<string> = async () => 'PONG',
  ) {
    super();
  }
  ping() {
    return this.pong();
  }
  becomeReady() {
    this.status = 'ready';
    this.emit('ready');
  }
}
const asRedis = (f: FakeRedis) => f as unknown as Redis;

describe('H-5 waitForRedisReady', () => {
  it('H-5: an already ready client resolves true immediately', async () => {
    expect(await waitForRedisReady(asRedis(new FakeRedis('ready')), 5_000)).toBe(true);
  });

  it('H-5: a connecting client that becomes ready within the timeout resolves true and removes its listener', async () => {
    const r = new FakeRedis('connecting');
    const p = waitForRedisReady(asRedis(r), 5_000);
    expect(r.listenerCount('ready')).toBe(1);
    setTimeout(() => r.becomeReady(), 10);
    expect(await p).toBe(true);
    expect(r.listenerCount('ready')).toBe(0);
  });

  it('H-5: a client that never becomes ready resolves false after the timeout (no hang, no leaked listener)', async () => {
    const r = new FakeRedis('connecting');
    const started = Date.now();
    expect(await waitForRedisReady(asRedis(r), 60)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(r.listenerCount('ready')).toBe(0);
  });

  it('H-5: a zero timeout reports the current state', async () => {
    expect(await waitForRedisReady(asRedis(new FakeRedis('connecting')), 0)).toBe(false);
  });
});

describe('H-5 pingRedis grace', () => {
  it('H-5: ready client answers PONG -> true', async () => {
    expect(await pingRedis(asRedis(new FakeRedis('ready')))).toBe(true);
  });

  it('H-5: a client still connecting is given a grace period and reports up when it becomes ready in time', async () => {
    const r = new FakeRedis('connecting');
    setTimeout(() => r.becomeReady(), 20);
    expect(await pingRedis(asRedis(r), 1_000)).toBe(true);
  });

  it.each(['connecting', 'connect', 'reconnecting', 'wait'])(
    'H-5: status %s that never becomes ready is down after the grace',
    async (status) => {
      const started = Date.now();
      expect(await pingRedis(asRedis(new FakeRedis(status)), 50)).toBe(false);
      expect(Date.now() - started).toBeLessThan(2_000);
    },
  );

  it.each(['end', 'close', 'disconnecting'])(
    'H-5: status %s is down at once, without waiting for the grace',
    async (status) => {
      const started = Date.now();
      expect(await pingRedis(asRedis(new FakeRedis(status)), 5_000)).toBe(false);
      expect(Date.now() - started).toBeLessThan(500);
    },
  );

  it('H-5: a ping error or a non-PONG answer is down', async () => {
    expect(
      await pingRedis(
        asRedis(
          new FakeRedis('ready', async () => {
            throw new Error('boom');
          }),
        ),
      ),
    ).toBe(false);
    expect(await pingRedis(asRedis(new FakeRedis('ready', async () => 'NOPE')))).toBe(false);
  });

  it('H-5: the default grace is short (readiness probes must not stall)', async () => {
    const spy = vi.fn();
    const r = new FakeRedis('reconnecting');
    r.once('ready', spy);
    const started = Date.now();
    expect(await pingRedis(asRedis(r))).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
});
