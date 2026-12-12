import { BookingEvents } from '@propsquare/application-bookings';
import {
  processScheduledJob,
  redisConnectionFromUrl,
  SystemTenantDirectory,
  type Tx,
  UuidV7Generator,
  withTenantTransaction,
  type ScheduleQueue,
} from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDispatcher } from '../src/composition/build';
import { bookingsScheduledJobs } from '../src/composition/bookings-jobs';
import { startWorkerScheduler } from '../src/scheduler/composition';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';
import {
  noticeRequests,
  outboxCount,
  outboxEnvelopes,
  seedBooking,
  seedReminder,
  seedTenant,
} from './support/bookings';

/**
 * BKG-10 and BKG-04 scheduled jobs of the worker on a simulated clock (ADR-0006): the real BullMQ scheduler, the real
 * tenant fan-out and the migrated database. Every test uses its own instants, so slot job ids never collide.
 */
let db: WorkerDb;
let redis: StartedRedisContainer;
let connection: ReturnType<typeof redisConnectionFromUrl>;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
const HOUR = 3_600_000;
const MIN = 60_000;
const silentAlerts = { alert: () => undefined };
const REMINDER_EVENT = BookingEvents.reminderDue;
const EXPIRED_EVENT = BookingEvents.expired;
const CONFIG = {
  kek,
  reminderEveryMs: MIN,
  holdSweepEveryMs: MIN,
  batchSize: 100,
  idempotencyRetentionMs: 24 * HOUR,
  idempotencyPurgeEveryMs: HOUR,
};

beforeAll(async () => {
  db = await startWorkerDb();
  redis = await new RedisContainer('redis:7-alpine').start();
  connection = redisConnectionFromUrl(redis.getConnectionUrl());
}, 240_000);

afterAll(async () => {
  await redis?.stop();
  await db?.stop();
});

async function until(check: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 100));
  }
}

const settle = () => new Promise((r) => setTimeout(r, 400));

/** A worker scheduler on the simulated clock. The periodic timer is parked; tests drive every tick. */
function scheduler(clock: FixedClock) {
  return startWorkerScheduler({
    connection,
    appPool: db.appPool,
    systemPool: db.systemPool,
    clock,
    ids,
    alerts: silentAlerts,
    definitions: bookingsScheduledJobs(CONFIG),
    tickMs: 3_600_000_000,
    onTickError: () => undefined,
  });
}

describe('BKG-10 reminders on a simulated clock (worker scheduler)', () => {
  it('BKG-10: Given a confirmed booking with 24 h and 2 h reminders, When the clock advances, Then each reminder is emitted once at its due instant and never early', async () => {
    const start = new Date('2027-01-05T04:30:00Z');
    const clock = new FixedClock(new Date(start.getTime() - 25 * HOUR));
    const tenant = await seedTenant(db);
    const b = await seedBooking(db, tenant, { status: 'confirmed', startsAt: start });
    await seedReminder(db, b, 24);
    await seedReminder(db, b, 2);
    const s = scheduler(clock);
    try {
      await s.tick();
      await settle();
      expect(await outboxCount(db, tenant, REMINDER_EVENT)).toBe(0);

      clock.advanceMs(HOUR); // T-24h
      await s.tick();
      await until(async () => (await outboxCount(db, tenant, REMINDER_EVENT)) >= 1);
      await s.tick(); // same slot again
      await settle();
      expect(await outboxCount(db, tenant, REMINDER_EVENT)).toBe(1);

      clock.advanceMs(22 * HOUR); // T-2h
      await s.tick();
      await until(async () => (await outboxCount(db, tenant, REMINDER_EVENT)) >= 2);
      await settle();
      const offsets = (await outboxEnvelopes(db, tenant, REMINDER_EVENT))
        .map((e) => e.payload.offsetHours)
        .sort((x, y) => Number(x) - Number(y));
      expect(offsets).toEqual([2, 24]);
    } finally {
      await s.stop();
    }
  }, 120_000);

  it('BKG-10: Given the 24 h and 2 h reminders delivered twice, When the notification consumer runs, Then the member gets exactly one notification per reminder', async () => {
    const start = new Date('2027-01-06T04:30:00Z');
    const clock = new FixedClock(new Date(start.getTime() - 25 * HOUR));
    const tenant = await seedTenant(db);
    const b = await seedBooking(db, tenant, { status: 'confirmed', startsAt: start });
    await seedReminder(db, b, 24);
    await seedReminder(db, b, 2);
    const s = scheduler(clock);
    try {
      clock.advanceMs(HOUR);
      await s.tick();
      await until(async () => (await outboxCount(db, tenant, REMINDER_EVENT)) >= 1);
      clock.advanceMs(22 * HOUR);
      await s.tick();
      await until(async () => (await outboxCount(db, tenant, REMINDER_EVENT)) >= 2);
      // A15 (I7 slice 3, ADR-0018 M4 / OQ-342): "delivered" is read as the notice request the notifier wrote to its outbox.
      const dispatcher = buildDispatcher(workerDeps(db, kek));
      for (const e of await outboxEnvelopes(db, tenant, REMINDER_EVENT)) {
        await dispatcher.dispatch(e);
        await dispatcher.dispatch(e);
      }
      expect(await noticeRequests(db, tenant)).toHaveLength(2);
    } finally {
      await s.stop();
    }
  }, 120_000);

  it('BKG-10: Given a booking cancelled before the 2 h reminder, When that instant passes, Then no 2 h reminder is emitted and the row is voided', async () => {
    const start = new Date('2027-01-07T04:30:00Z');
    const clock = new FixedClock(new Date(start.getTime() - 2 * HOUR));
    const tenant = await seedTenant(db);
    const b = await seedBooking(db, tenant, { status: 'cancelled', startsAt: start });
    const reminder = await seedReminder(db, b, 2);
    const s = scheduler(clock);
    try {
      await s.tick();
      await settle();
      expect(await outboxCount(db, tenant, REMINDER_EVENT)).toBe(0);
      const { rows } = await db.superPool.query<{ cancelled_at: Date | null; sent_at: Date | null }>(
        'SELECT cancelled_at, sent_at FROM bookings.booking_reminder WHERE id = $1',
        [reminder],
      );
      expect(rows[0]!.cancelled_at).not.toBeNull();
      expect(rows[0]!.sent_at).toBeNull();
    } finally {
      await s.stop();
    }
  }, 120_000);
});

describe('BKG-04 stale-hold sweep on a simulated clock (worker scheduler)', () => {
  it('BKG-04: Given a hold whose window closes at T, When the clock reaches T, Then the sweep expires it exactly once and a confirmed booking is untouched', async () => {
    const lapse = new Date('2027-01-08T03:30:00Z');
    const clock = new FixedClock(new Date(lapse.getTime() - MIN));
    const tenant = await seedTenant(db);
    const hold = await seedBooking(db, tenant, {
      status: 'held',
      startsAt: new Date('2027-01-08T10:00:00Z'),
      holdExpiresAt: lapse,
    });
    const confirmedMeanwhile = await seedBooking(db, tenant, {
      status: 'confirmed',
      startsAt: new Date('2027-01-08T12:00:00Z'),
      holdExpiresAt: new Date(lapse.getTime() - HOUR),
    });
    const s = scheduler(clock);
    try {
      await s.tick();
      await settle();
      const before = await db.superPool.query<{ status: string }>('SELECT status FROM bookings.booking WHERE id = $1', [
        hold.id,
      ]);
      expect(before.rows[0]!.status).toBe('held');

      clock.advanceMs(MIN); // T: the hold lapses
      await s.tick();
      await until(async () => (await outboxCount(db, tenant, EXPIRED_EVENT)) >= 1);
      await s.tick();
      await settle();
      expect(await outboxCount(db, tenant, EXPIRED_EVENT)).toBe(1);
      const after = await db.superPool.query<{ id: string; status: string }>(
        'SELECT id, status FROM bookings.booking WHERE tenant_id = $1 ORDER BY id',
        [tenant],
      );
      const byId = new Map(after.rows.map((r) => [r.id, r.status]));
      expect(byId.get(hold.id)).toBe('expired');
      expect(byId.get(confirmedMeanwhile.id)).toBe('confirmed');
    } finally {
      await s.stop();
    }
  }, 120_000);
});

describe('m2 expired idempotency keys are purged by the bookings job on a simulated clock', () => {
  /** An idempotency claim of the bookings schema, created at `createdAt` (test setup only). */
  const claim = (tenant: string, createdAt: Date, key: string) =>
    db.superPool.query(
      `INSERT INTO bookings.idempotency_key (tenant_id, key, request_hash, status_code, response, created_at)
       VALUES ($1, $2, 'hash', 201, '{}'::jsonb, $3)`,
      [tenant, key, createdAt],
    );
  const keysOf = async (tenant: string) =>
    (
      await db.superPool.query<{ key: string }>(
        'SELECT key FROM bookings.idempotency_key WHERE tenant_id = $1 ORDER BY key',
        [tenant],
      )
    ).rows.map((r) => r.key);

  it('m2: Given expired keys of tenant A and B and a live key of A, When the purge runs in batches of two, Then A keeps only its live key and B is untouched', async () => {
    const now = new Date('2027-01-10T04:30:00Z');
    const clock = new FixedClock(now);
    const tenantA = await seedTenant(db);
    const tenantB = await seedTenant(db);
    const expired = new Date(now.getTime() - 25 * HOUR);
    for (let i = 0; i < 5; i++) await claim(tenantA, expired, `a-expired-${i}`);
    await claim(tenantA, new Date(now.getTime() - HOUR), 'a-live');
    for (let i = 0; i < 2; i++) await claim(tenantB, expired, `b-expired-${i}`);
    const deps = {
      definitions: bookingsScheduledJobs({ ...CONFIG, batchSize: 2 }),
      clock,
      queue: { add: async () => undefined } as ScheduleQueue,
      directory: new SystemTenantDirectory(db.systemPool),
      withTenant: (t: string, fn: (tx: Tx) => Promise<unknown>) =>
        withTenantTransaction(db.appPool, { tenantId: t }, fn),
    };
    await processScheduledJob({ name: 'bookings.idempotency-purge', slot: now.toISOString(), tenantId: tenantA }, deps);
    expect(await keysOf(tenantA)).toEqual(['a-live']);
    expect(await keysOf(tenantB)).toEqual(['b-expired-0', 'b-expired-1']);
  });
});

describe('@isolation NFR-08 worker scheduled jobs', () => {
  it('@isolation NFR-08 BKG-10: Given due reminders and lapsed holds of tenant B, When tenant A child jobs run, Then tenant B rows are neither read into nor changed by A', async () => {
    const start = new Date('2027-01-09T04:30:00Z');
    const clock = new FixedClock(new Date(start.getTime() - 2 * HOUR));
    const tenantA = await seedTenant(db);
    const tenantB = await seedTenant(db);
    const bBooking = await seedBooking(db, tenantB, { status: 'confirmed', startsAt: start });
    const bReminder = await seedReminder(db, bBooking, 2);
    const bHold = await seedBooking(db, tenantB, {
      status: 'held',
      startsAt: new Date('2027-01-09T09:00:00Z'),
      holdExpiresAt: new Date(start.getTime() - 3 * HOUR),
    });
    const deps = {
      definitions: bookingsScheduledJobs(CONFIG),
      clock,
      queue: { add: async () => undefined } as ScheduleQueue,
      directory: new SystemTenantDirectory(db.systemPool),
      withTenant: (t: string, fn: (tx: Tx) => Promise<unknown>) =>
        withTenantTransaction(db.appPool, { tenantId: t }, fn),
    };
    const slot = clock.now().toISOString();
    await processScheduledJob({ name: 'bookings.reminder-dispatch', slot, tenantId: tenantA }, deps);
    await processScheduledJob({ name: 'bookings.stale-hold-sweep', slot, tenantId: tenantA }, deps);

    const r = await db.superPool.query<{ sent_at: Date | null; cancelled_at: Date | null }>(
      'SELECT sent_at, cancelled_at FROM bookings.booking_reminder WHERE id = $1',
      [bReminder],
    );
    expect(r.rows[0]).toEqual({ sent_at: null, cancelled_at: null });
    const h = await db.superPool.query<{ status: string }>('SELECT status FROM bookings.booking WHERE id = $1', [
      bHold.id,
    ]);
    expect(h.rows[0]!.status).toBe('held');
    expect(await outboxCount(db, tenantB, REMINDER_EVENT)).toBe(0);
  });

  it('@isolation NFR-08 ADR-0006: Given active and suspended tenants, When the parent job fans out, Then it enqueues one child per active tenant only', async () => {
    const start = new Date('2027-01-10T04:30:00Z');
    const active = await seedTenant(db);
    const suspended = await seedTenant(db, 'suspended');
    const added: string[] = [];
    const add: ScheduleQueue['add'] = async (_name, payload) => {
      if (payload.tenantId !== undefined) added.push(payload.tenantId);
    };
    const queue: ScheduleQueue = { add, addReplacingFailed: add };
    await processScheduledJob(
      { name: 'bookings.reminder-dispatch', slot: start.toISOString() },
      {
        definitions: bookingsScheduledJobs(CONFIG),
        clock: new FixedClock(start),
        queue,
        directory: new SystemTenantDirectory(db.systemPool),
        withTenant: async () => undefined as never,
      },
    );
    expect(added).toContain(active);
    expect(added).not.toContain(suspended);
  });
});

describe('@concurrency BKG-10 two replicas on the same slot', () => {
  it('@concurrency BKG-10: Given twelve due reminders, When two replicas tick the same slot at once, Then each reminder is emitted exactly once', async () => {
    const start = new Date('2027-01-11T04:30:00Z');
    const clock = new FixedClock(new Date(start.getTime() - 2 * HOUR));
    const tenant = await seedTenant(db);
    for (let i = 0; i < 12; i += 1) {
      const b = await seedBooking(db, tenant, { status: 'confirmed', startsAt: start });
      await seedReminder(db, b, 2);
    }
    const first = scheduler(clock);
    const second = scheduler(clock);
    try {
      await Promise.all([first.tick(), second.tick()]);
      await until(async () => (await outboxCount(db, tenant, REMINDER_EVENT)) >= 12);
      await settle();
      expect(await outboxCount(db, tenant, REMINDER_EVENT)).toBe(12);
    } finally {
      await first.stop();
      await second.stop();
    }
  }, 120_000);
});
