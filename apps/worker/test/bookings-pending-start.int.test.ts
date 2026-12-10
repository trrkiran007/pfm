import { redisConnectionFromUrl, UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookingsScheduledJobs } from '../src/composition/bookings-jobs';
import { startWorkerScheduler } from '../src/scheduler/composition';
import { startWorkerDb, type WorkerDb } from './support/db';
import { outboxEnvelopes, seedBooking, seedScope, seedTenant } from './support/bookings';

/**
 * I6 slice 5 worker (OQ-222, BKG-07, BR-BKG-05, OQ-224, NFR-08): the pending-at-start sweep on a simulated clock through the real
 * BullMQ scheduler and tenant fan-out. A paid booking still pending approval at its start is rejected by the system (reason code
 * `not_decided_before_start`, no initiator) with a full refund, its `rejected.v1` and `refund-due.v1` written in its own tenant;
 * nothing happens before the start; a free pending booking keeps the I3 behaviour; each tenant's child touches only its own
 * bookings (@isolation). Synthetic values only.
 */
let db: WorkerDb;
let redis: StartedRedisContainer;
let connection: ReturnType<typeof redisConnectionFromUrl>;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
const HOUR = 3_600_000;
const MIN = 60_000;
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

/** A paid booking still pending approval (fee 1,500.00, tax 270.00, deposit 5,000.00) with its payment decision. */
async function seedPaidPending(tenant: string, startsAt: Date, opts: { decided?: boolean } = {}) {
  const scope = await seedScope(db, tenant);
  const id = ids.next();
  const account = ids.next();
  const terms = JSON.stringify({
    termsHash: 'b'.repeat(64),
    canonicalTerms: '{"v":2}',
    amenity: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'staff_approval' },
    cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
  });
  const endsAt = new Date(startsAt.getTime() + HOUR);
  await db.superPool.query(
    `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, unit_id, member_id, starts_at, ends_at, blocked_during,
       head_count, exclusive, status, created_by_kind, terms_snapshot, version, fee_minor, tax_minor, deposit_minor,
       payment_option, charge_head_id, tax_rate_bp, hsn_sac, line_description, round_off_enabled, collecting_entity_id,
       round_off_minor, total_minor, priced_on)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, tstzrange($7, $8, '[)'), 1, true, 'pending_approval', 'consumer', $9::jsonb, 2,
       150000, 27000, 500000, 'online', $10, 1800, '999652', 'Amenity booking', true, $11, 0, 677000, '2026-12-01')`,
    [
      id,
      tenant,
      scope.property,
      scope.amenity,
      ids.next(),
      ids.next(),
      startsAt,
      endsAt,
      terms,
      ids.next(),
      ids.next(),
    ],
  );
  if (opts.decided !== false)
    await db.superPool.query(
      `INSERT INTO bookings.booking_payment (id, tenant_id, property_id, booking_id, payment_id, account_id, amount_minor,
         source, outcome) VALUES ($1,$2,$3,$4,$5,$6,677000,'online','pending_approval')`,
      [ids.next(), tenant, scope.property, id, ids.next(), account],
    );
  return { id, account, property: scope.property };
}

const statusOf = async (id: string) =>
  (await db.superPool.query<{ status: string }>(`SELECT status FROM bookings.booking WHERE id = $1`, [id])).rows[0]
    ?.status;

describe('@isolation OQ-222 the pending-at-start sweep (worker scheduler, simulated clock)', () => {
  it('@isolation OQ-222 / NFR-08: at the start each tenant child rejects its own paid pending booking with a full refund-due in its own tenant; nothing before the start; a free pending booking is untouched', async () => {
    const start = new Date('2027-02-03T04:30:00Z');
    const clock = new FixedClock(new Date(start.getTime() - 5 * MIN));
    const tenantA = await seedTenant(db);
    const tenantB = await seedTenant(db);
    const a = await seedPaidPending(tenantA, start);
    const b = await seedPaidPending(tenantB, start);
    const free = await seedBooking(db, tenantA, { status: 'pending_approval', startsAt: start });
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
      await s.tick();
      await settle();
      expect([await statusOf(a.id), await statusOf(b.id)]).toEqual(['pending_approval', 'pending_approval']);
      clock.advanceMs(5 * MIN);
      await s.tick();
      await until(async () => (await statusOf(a.id)) === 'rejected' && (await statusOf(b.id)) === 'rejected');
      await settle();
      expect(await statusOf(free.id)).toBe('pending_approval');
      for (const [tenant, booking] of [
        [tenantA, a],
        [tenantB, b],
      ] as const) {
        const rejected = await outboxEnvelopes(db, tenant, 'bookings.booking.rejected.v1');
        expect(rejected.map((e) => [e.aggregateId, e.payload.systemReason, e.payload.cancelInitiator])).toEqual([
          [booking.id, 'not_decided_before_start', null],
        ]);
        const due = await outboxEnvelopes(db, tenant, 'bookings.booking.refund-due.v1');
        expect(due.map((e) => e.payload)).toEqual([
          expect.objectContaining({
            bookingId: booking.id,
            accountId: booking.account,
            initiator: 'system',
            refundMinor: '677000',
          }),
        ]);
      }
      await s.tick();
      await settle();
      expect(await outboxEnvelopes(db, tenantA, 'bookings.booking.refund-due.v1')).toHaveLength(1);
    } finally {
      await s.stop();
    }
  }, 120_000);
});

describe('OQ-210 / NFR-13 (I6 slice 5 fix F7) the sweep alerts through the worker monitor', () => {
  it('OQ-210 / NFR-13: a paid pending booking with no decision naming an account is still rejected with refund-due (no account) and alerted with ids only', async () => {
    const start = new Date('2027-03-03T04:30:00Z');
    const clock = new FixedClock(start);
    const tenant = await seedTenant(db);
    const p = await seedPaidPending(tenant, start, { decided: false });
    const alerts: { name: string; attrs: Readonly<Record<string, string>> }[] = [];
    const monitor = {
      count: () => undefined,
      alert: (name: string, attrs: Readonly<Record<string, string>>) => void alerts.push({ name, attrs }),
    };
    const s = startWorkerScheduler({
      connection,
      appPool: db.appPool,
      systemPool: db.systemPool,
      clock,
      ids,
      alerts: { alert: () => undefined },
      definitions: bookingsScheduledJobs({ ...CONFIG, monitor }),
      tickMs: 3_600_000_000,
      onTickError: () => undefined,
    });
    try {
      await s.tick();
      await until(async () => (await statusOf(p.id)) === 'rejected');
      await settle();
      const due = await outboxEnvelopes(db, tenant, 'bookings.booking.refund-due.v1');
      expect(due.map((e) => e.payload)).toEqual([
        expect.objectContaining({ bookingId: p.id, previousStatus: 'pending_approval', refundMinor: '677000' }),
      ]);
      expect(due[0]?.payload).not.toHaveProperty('accountId');
      expect(alerts).toEqual([
        {
          name: 'booking_refund_without_account',
          attrs: { tenantId: tenant, propertyId: p.property, bookingId: p.id },
        },
      ]);
    } finally {
      await s.stop();
    }
  }, 120_000);
});
