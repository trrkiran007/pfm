import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { createPool, redisConnectionFromUrl, UuidV7Generator, type ScheduledJobDefinition } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startWorkerScheduler } from '../src/scheduler/composition';

// Scheduler wiring of the worker (ADR-0006): a simulated clock drives the ticks; the system pool is never queried
// by a system job that succeeds, so it points at an unused database URL.
let redis: StartedRedisContainer;
let connection: ReturnType<typeof redisConnectionFromUrl>;
const unusedPool = createPool({ connectionString: 'postgres://ps_system:unused@127.0.0.1:1/unused', max: 1 });
const silentAlerts = { alert: () => undefined };

beforeAll(async () => {
  redis = await new RedisContainer('redis:7-alpine').start();
  connection = redisConnectionFromUrl(redis.getConnectionUrl());
}, 120_000);

afterAll(async () => {
  await unusedPool.end().catch(() => undefined);
  await redis?.stop();
});

async function until(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('ADR-0006 worker scheduler with a simulated clock', () => {
  it('ADR-0006: Given the worker scheduler and a simulated clock, When two ticks run in one slot, Then the job runs once, and the next slot runs it again', async () => {
    const clock = new FixedClock(new Date('2026-11-22T10:00:00.000Z'));
    const runs: string[] = [];
    const def: ScheduledJobDefinition = {
      kind: 'system',
      name: 'test.worker.sweep',
      everyMs: 60_000,
      run: async (ctx) => {
        runs.push(ctx.slot.toISOString());
      },
    };
    const scheduler = startWorkerScheduler({
      connection,
      appPool: unusedPool,
      systemPool: unusedPool,
      clock,
      ids: new UuidV7Generator(),
      alerts: silentAlerts,
      definitions: [def],
      tickMs: 60_000_000,
      onTickError: () => undefined,
    });
    try {
      await scheduler.tick();
      await scheduler.tick();
      await until(() => runs.length >= 1);
      await new Promise((r) => setTimeout(r, 300));
      expect(runs).toEqual(['2026-11-22T10:00:00.000Z']);

      clock.advanceMs(60_000);
      await scheduler.tick();
      await until(() => runs.length >= 2);
      expect(runs[1]).toBe('2026-11-22T10:01:00.000Z');
    } finally {
      await scheduler.stop();
    }
  }, 60_000);
});
