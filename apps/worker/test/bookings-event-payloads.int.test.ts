import { BookingEvents } from '@propsquare/application-bookings';
import { BOOKINGS_EVENT_SCHEMAS } from '@propsquare/contracts';
import { redisConnectionFromUrl, UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookingsScheduledJobs } from '../src/composition/bookings-jobs';
import { startWorkerScheduler } from '../src/scheduler/composition';
import { startWorkerDb, type WorkerDb } from './support/db';
import { outboxCount, outboxEnvelopes, seedBooking, seedReminder, seedTenant } from './support/bookings';

/**
 * ADR-0006 contract check for the two events only the worker emits (reminder-due by the dispatcher, expired by the
 * stale-hold sweep): the stored payload parses with its strict contract schema (no extra keys) and carries ids,
 * instants, numbers and status only (CLAUDE.md section 10).
 */
let db: WorkerDb;
let redis: StartedRedisContainer;
let connection: ReturnType<typeof redisConnectionFromUrl>;
const ids = new UuidV7Generator();
const HOUR = 3_600_000;
const MIN = 60_000;
const CONFIG = {
  kek: randomBytes(32),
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

describe('ADR-0006 worker-emitted bookings event payloads', () => {
  it('ADR-0006 / BKG-10 / BKG-04: Given a due reminder and a lapsed hold, When the scheduler runs, Then reminder-due and expired payloads parse strictly and hold ids only', async () => {
    const start = new Date('2027-02-03T04:30:00Z');
    const clock = new FixedClock(new Date(start.getTime() - 3 * HOUR));
    const tenant = await seedTenant(db);
    const confirmed = await seedBooking(db, tenant, { status: 'confirmed', startsAt: start });
    await seedReminder(db, confirmed, 2);
    await seedBooking(db, tenant, {
      status: 'held',
      startsAt: new Date('2027-02-03T09:00:00Z'),
      holdExpiresAt: new Date(start.getTime() - 3 * HOUR),
    });
    const s = startWorkerScheduler({
      connection,
      appPool: db.appPool,
      systemPool: db.systemPool,
      clock,
      ids,
      alerts: { alert: () => undefined },
      definitions: bookingsScheduledJobs(CONFIG),
      tickMs: 3_600_000_000,
      onTickError: () => undefined,
    });
    try {
      clock.advanceMs(HOUR); // T-2h: the reminder is due; the hold has long lapsed
      await s.tick();
      await until(
        async () =>
          (await outboxCount(db, tenant, BookingEvents.reminderDue)) >= 1 &&
          (await outboxCount(db, tenant, BookingEvents.expired)) >= 1,
      );
    } finally {
      await s.stop();
    }
    for (const type of [BookingEvents.reminderDue, BookingEvents.expired]) {
      const [envelope] = await outboxEnvelopes(db, tenant, type);
      expect(envelope, type).toBeDefined();
      const schema = BOOKINGS_EVENT_SCHEMAS[type] as unknown as {
        strict: () => { safeParse: (v: unknown) => { success: boolean; error?: unknown } };
      };
      const parsed = schema.strict().safeParse(envelope!.payload);
      expect(parsed.success, `${type}: ${JSON.stringify(envelope!.payload)} ${JSON.stringify(parsed.error)}`).toBe(
        true,
      );
      expect(JSON.stringify(envelope!.payload)).not.toMatch(/@|\+91\d/);
    }
  }, 120_000);
});
