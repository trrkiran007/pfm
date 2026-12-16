import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { FixedClock } from '@propsquare/shared-kernel';
import { UuidV7Generator } from '../src/ids';
import { LoggingAlertSink } from '../src/alerts';
import { BullMqScheduleQueue, startScheduledJobWorker } from '../src/scheduler/bullmq-scheduler';
import {
  processScheduledJob,
  SchedulerTicker,
  type ScheduledJobDefinition,
  type TenantJobDefinition,
} from '../src/scheduler/scheduler';
import { redisConnectionFromUrl, withTenantTransaction, type Pool } from '../src';
import {
  createFixtureContext,
  FIXTURE_SCHEMA,
  PROPERTY_A1,
  seedWidgets,
  startPostgres,
  TENANT_A,
  TENANT_B,
  uuidN,
  type TestDb,
} from './support/postgres';
import { SCHEDULED_JOBS_QUEUE } from '../src/scheduler/scheduler';
import type { Logger } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const T0 = new Date('2026-11-22T10:00:00.000Z');
const EVERY = 60_000;

let db: TestDb;
let redis: StartedRedisContainer;
let connection: ReturnType<typeof redisConnectionFromUrl>;

beforeAll(async () => {
  db = await startPostgres();
  await createFixtureContext(db);
  redis = await new RedisContainer('redis:7-alpine').start();
  connection = redisConnectionFromUrl(redis.getConnectionUrl());
}, 240_000);

afterAll(async () => {
  await db?.stop();
  await redis?.stop();
});

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const silentLogger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
} as unknown as Logger;

describe('ADR-0006 scheduled jobs on BullMQ with a simulated clock', () => {
  it('ADR-0006: Given a simulated clock, When ticked twice inside one slot, Then the job runs once; the next slot runs it again', async () => {
    const clock = new FixedClock(T0);
    const runs: string[] = [];
    const def: ScheduledJobDefinition = {
      kind: 'system',
      name: 'test.sweep.slot-once',
      everyMs: EVERY,
      run: async (ctx) => {
        runs.push(ctx.slot.toISOString());
      },
    };
    const queue = new BullMqScheduleQueue(connection, `${SCHEDULED_JOBS_QUEUE}.slot-once`);
    const worker = startScheduledJobWorker({
      connection,
      queueName: `${SCHEDULED_JOBS_QUEUE}.slot-once`,
      systemPool: db.systemPool as Pool,
      ids: new UuidV7Generator(),
      alerts: new LoggingAlertSink(silentLogger),
      processor: {
        definitions: [def],
        clock,
        queue,
        directory: { activeTenantIds: async () => [] },
        withTenant: async () => undefined as never,
      },
    });
    try {
      const ticker = new SchedulerTicker({ clock, queue, definitions: [def] });
      await ticker.tick();
      clock.advanceMs(20_000);
      await ticker.tick();
      await until(() => runs.length >= 1);
      await new Promise((r) => setTimeout(r, 300));
      expect(runs).toEqual([T0.toISOString()]);

      clock.advanceMs(EVERY);
      await ticker.tick();
      await until(() => runs.length >= 2);
      expect(runs[1]).toBe(new Date(T0.getTime() + EVERY).toISOString());
    } finally {
      await worker.close();
      await queue.close();
    }
  }, 60_000);

  it('ADR-0006: Given a job that keeps failing, When its attempts are used up, Then it is dead-lettered once with its context', async () => {
    const clock = new FixedClock(T0);
    const queueName = `${SCHEDULED_JOBS_QUEUE}.dead`;
    const def: ScheduledJobDefinition = {
      kind: 'system',
      name: 'test.sweep.always-fails',
      everyMs: EVERY,
      attempts: 2,
      run: async () => {
        throw new Error('sweep failed');
      },
    };
    const queue = new BullMqScheduleQueue(connection, queueName);
    const worker = startScheduledJobWorker({
      connection,
      queueName,
      systemPool: db.systemPool as Pool,
      ids: new UuidV7Generator(),
      alerts: new LoggingAlertSink(silentLogger),
      processor: {
        definitions: [def],
        clock,
        queue,
        directory: { activeTenantIds: async () => [] },
        withTenant: async () => undefined as never,
      },
    });
    try {
      await new SchedulerTicker({ clock, queue, definitions: [def] }).tick();
      await until(async () => {
        const r = await db.superPool.query(
          `SELECT attempts, error FROM platform.dead_letter WHERE queue = $1 AND job_name = $2`,
          [queueName, def.name],
        );
        return r.rowCount === 1;
      });
      const r = await db.superPool.query<{ attempts: number; error: string }>(
        `SELECT attempts, error FROM platform.dead_letter WHERE queue = $1 AND job_name = $2`,
        [queueName, def.name],
      );
      expect(r.rows[0]).toEqual({ attempts: 2, error: 'sweep failed' });
    } finally {
      await worker.close();
      await queue.close();
    }
  }, 60_000);
});

describe('ADR-0006 @isolation a tenant child runs only inside its own tenant', () => {
  it('ADR-0006 @isolation: Given widgets of two tenants, When the child for tenant A runs, Then it sees only tenant A rows and cannot write into tenant B', async () => {
    await seedWidgets(db, [
      { id: uuidN(0x1001), tenantId: TENANT_A, propertyId: PROPERTY_A1, name: 'a-1' },
      { id: uuidN(0x1002), tenantId: TENANT_A, propertyId: PROPERTY_A1, name: 'a-2' },
      { id: uuidN(0x2001), tenantId: TENANT_B, propertyId: PROPERTY_A1, name: 'b-1' },
    ]);
    const def: TenantJobDefinition = {
      kind: 'tenant',
      name: 'test.tenant.isolation',
      everyMs: EVERY,
      run: async ({ tenantId, tx }) => {
        const seen = await tx.client.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${FIXTURE_SCHEMA}.widget`);
        const foreign = await tx.client
          .query(
            `INSERT INTO ${FIXTURE_SCHEMA}.widget (id, tenant_id, property_id, name) VALUES (gen_random_uuid(), $1, $2, 'intruder')`,
            [TENANT_B, PROPERTY_A1],
          )
          .then(
            () => 'written',
            () => 'denied',
          );
        observed.push({ tenantId, rows: seen.rows.map((r) => r.tenant_id), foreign });
      },
    };
    const observed: Array<{ tenantId: string; rows: string[]; foreign: string }> = [];
    await processScheduledJob(
      { name: def.name, slot: T0.toISOString(), tenantId: TENANT_A },
      {
        definitions: [def],
        clock: new FixedClock(T0),
        queue: { add: async () => undefined, addReplacingFailed: async () => undefined },
        directory: { activeTenantIds: async () => [TENANT_A, TENANT_B] },
        withTenant: (tenantId, fn) => withTenantTransaction(db.appPool, { tenantId }, fn),
      },
    );
    expect(observed).toHaveLength(1);
    expect(observed[0]?.tenantId).toBe(TENANT_A);
    expect(observed[0]?.rows.length).toBeGreaterThan(0);
    expect(observed[0]?.rows.every((t) => t === TENANT_A)).toBe(true);
    expect(observed[0]?.foreign).toBe('denied');
  });
});
