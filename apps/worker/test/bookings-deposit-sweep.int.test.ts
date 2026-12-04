import { redisConnectionFromUrl, UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookingsScheduledJobs } from '../src/composition/bookings-jobs';
import { startWorkerScheduler } from '../src/scheduler/composition';
import { startWorkerDb, type WorkerDb } from './support/db';
import { outboxEnvelopes, seedScope, seedTenant } from './support/bookings';

/**
 * I6 slice 8 worker (BKG-12, OQ-220, BR-BKG-09, NFR-08): the flag-off deposit sweep on a simulated clock through the real BullMQ
 * scheduler and tenant fan-out (the scheduler only enumerates tenants; each child runs as ps_app in its tenant's RLS
 * transaction). A tenant with `bkg.deposit_release` off has each ended paid booking's deposit released in full by the system
 * (one decision row, its `deposit.released.v1` in its own tenant), nothing before the end and nothing twice; a tenant with the
 * flag on is left to its staff; each child touches only its own bookings (@isolation). Synthetic values only.
 */
let db: WorkerDb;
let redis: StartedRedisContainer;
let connection: ReturnType<typeof redisConnectionFromUrl>;
const ids = new UuidV7Generator();
const kek = randomBytes(32);
const HOUR = 3_600_000;
const MIN = 60_000;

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

/** A confirmed paid booking (fee 1,500.00, tax 270.00, deposit 5,000.00) with its confirming payment decision. */
async function seedPaidConfirmed(tenant: string, startsAt: Date, status = 'confirmed') {
  const scope = await seedScope(db, tenant);
  const id = ids.next();
  const account = ids.next();
  const terms = JSON.stringify({
    termsHash: 'c'.repeat(64),
    canonicalTerms: '{"v":2}',
    amenity: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
    cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
  });
  const endsAt = new Date(startsAt.getTime() + HOUR);
  await db.superPool.query(
    `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, unit_id, member_id, starts_at, ends_at, blocked_during,
       head_count, exclusive, status, created_by_kind, terms_snapshot, version, fee_minor, tax_minor, deposit_minor,
       payment_option, charge_head_id, tax_rate_bp, hsn_sac, line_description, round_off_enabled, collecting_entity_id,
       round_off_minor, total_minor, priced_on)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, tstzrange($7, $8, '[)'), 1, true, $12, 'consumer', $9::jsonb, 2,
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
      status,
    ],
  );
  await db.superPool.query(
    `INSERT INTO bookings.booking_payment (id, tenant_id, property_id, booking_id, payment_id, account_id, amount_minor,
       source, outcome) VALUES ($1,$2,$3,$4,$5,$6,677000,'online','confirmed')`,
    [ids.next(), tenant, scope.property, id, ids.next(), account],
  );
  return { id, account, property: scope.property };
}

const decisionsOf = async (id: string) =>
  (
    await db.superPool.query<{ tenant: string; state: string; released: string; by: string }>(
      `SELECT tenant_id::text AS tenant, state, released_minor::text AS released, decided_by AS by
         FROM bookings.booking_deposit WHERE booking_id = $1`,
      [id],
    )
  ).rows;

describe('@isolation OQ-220 the flag-off deposit sweep (worker scheduler, simulated clock)', () => {
  it('@isolation OQ-220 / NFR-08: after the end each flag-off tenant child releases its own ended deposits in full (system) with deposit.released.v1 in its own tenant; nothing before the end or twice; a flag-on tenant is untouched', async () => {
    const start = new Date('2027-04-07T04:30:00Z');
    const end = new Date(start.getTime() + HOUR);
    const clock = new FixedClock(new Date(end.getTime() - 5 * MIN));
    const tenantA = await seedTenant(db);
    const tenantB = await seedTenant(db);
    const tenantOn = await seedTenant(db);
    const a = await seedPaidConfirmed(tenantA, start);
    const aNoShow = await seedPaidConfirmed(tenantA, start, 'no_show');
    const b = await seedPaidConfirmed(tenantB, start);
    const on = await seedPaidConfirmed(tenantOn, start);
    const asked: string[] = [];
    const s = startWorkerScheduler({
      connection,
      appPool: db.appPool,
      systemPool: db.systemPool,
      clock,
      ids,
      alerts: { alert: () => undefined },
      definitions: bookingsScheduledJobs({
        kek,
        reminderEveryMs: MIN,
        holdSweepEveryMs: MIN,
        batchSize: 100,
        idempotencyRetentionMs: 24 * HOUR,
        idempotencyPurgeEveryMs: HOUR,
        flags: {
          isEnabled: async (t) => {
            asked.push(t);
            return t === tenantOn;
          },
        },
        pool: db.appPool,
      }),
      tickMs: 3_600_000_000,
      onTickError: () => undefined,
    });
    try {
      await s.tick();
      await settle();
      expect([...(await decisionsOf(a.id)), ...(await decisionsOf(b.id))]).toEqual([]);
      clock.advanceMs(5 * MIN);
      await s.tick();
      await until(
        async () =>
          (await decisionsOf(a.id)).length === 1 &&
          (await decisionsOf(aNoShow.id)).length === 1 &&
          (await decisionsOf(b.id)).length === 1,
      );
      await settle();
      for (const [tenant, booking] of [
        [tenantA, a],
        [tenantA, aNoShow],
        [tenantB, b],
      ] as const)
        expect(await decisionsOf(booking.id)).toEqual([
          { tenant, state: 'released', released: '500000', by: 'system' },
        ]);
      expect(await decisionsOf(on.id)).toEqual([]);
      expect(asked).toEqual(expect.arrayContaining([tenantA, tenantB, tenantOn]));
      const eventsA = await outboxEnvelopes(db, tenantA, 'bookings.deposit.released.v1');
      expect(
        eventsA.map((e) => [e.aggregateId, e.payload.releasedMinor, e.payload.decidedBy, e.payload.accountId]).sort(),
      ).toEqual(
        [
          [a.id, '500000', 'system', a.account],
          [aNoShow.id, '500000', 'system', aNoShow.account],
        ].sort(),
      );
      const eventsB = await outboxEnvelopes(db, tenantB, 'bookings.deposit.released.v1');
      expect(eventsB.map((e) => e.aggregateId)).toEqual([b.id]);
      expect(await outboxEnvelopes(db, tenantOn, 'bookings.deposit.released.v1')).toEqual([]);
      // A second tick decides nothing again.
      await s.tick();
      await settle();
      expect(await outboxEnvelopes(db, tenantA, 'bookings.deposit.released.v1')).toHaveLength(2);
      expect(await decisionsOf(a.id)).toHaveLength(1);
    } finally {
      await s.stop();
    }
  }, 120_000);
});
