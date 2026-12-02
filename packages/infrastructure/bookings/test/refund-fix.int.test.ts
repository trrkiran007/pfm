import type { Booking, BookingChargeSnapshot, BookingState } from '@propsquare/domain-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingPaymentRepository, DrizzleBookingRepository } from '../src/repositories';
import { bookingJobTxOn } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 5 fix pass over PostgreSQL (migration 0103; BR-BKG-05, OQ-268 / owner ruling R21, BR-MNY-03, OQ-222, NFR-08). A
 * full-basis refund returns the charge's round-off: `refund_round_off_minor` (signed, -50 to 50) is written beside the split and
 * read back as `refundSplit.roundOffMinor`; the split and it sum to `refund_minor`; it exists only with a split; once recorded it
 * never changes for any role (the booking guard). No part of the split is ever negative even when the parts still sum (mutant
 * M6). F8: the sweep's claim requires the charge snapshot, so free pending bookings ahead of a paid one never fill a batch.
 * Synthetic values only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const START = new Date('2026-12-14T04:30:00Z');
const NOW = new Date('2026-12-01T04:30:00Z');
const KEK = Buffer.alloc(32, 9);

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

async function seedAmenity(tenant: string, property: string): Promise<string> {
  const amenity = ids.next();
  await db.superPool.query(
    `INSERT INTO bookings.amenity (id, tenant_id, property_id, name, category, capacity, status, mode, approval_mode,
                                   slot_minutes, buffer_minutes, eligibility, limits, version)
     VALUES ($1,$2,$3,$4,'Hall',1,'active','exclusive','auto_confirm',60,0,'{}'::jsonb,'{}'::jsonb,1)`,
    [amenity, tenant, property, `Hall ${amenity}`],
  );
  return amenity;
}

const charge = (): BookingChargeSnapshot => ({
  chargeHeadId: ids.next(),
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: ids.next(),
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
});

function paid(
  tenantId: string,
  propertyId: string,
  amenityId: string,
  status: BookingState,
  startsAt = START,
): Booking {
  const c = charge();
  return {
    id: ids.next(),
    tenantId,
    propertyId,
    amenityId,
    unitId: ids.next(),
    memberId: ids.next(),
    startsAt,
    endsAt: new Date(startsAt.getTime() + 3_600_000),
    blockedUntil: new Date(startsAt.getTime() + 3_600_000),
    headCount: 1,
    exclusive: true,
    status,
    holdExpiresAt: new Date(NOW.getTime() + 10 * 60_000),
    feeMinor: c.feeMinor,
    taxMinor: c.taxMinor,
    depositMinor: c.depositMinor,
    refundMinor: 0n,
    currency: 'INR',
    termsHash: 'b'.repeat(64),
    canonicalTerms: '{"v":2}',
    amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'staff_approval' },
    cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
    createdByKind: 'consumer',
    decisionReason: null,
    cancelInitiator: null,
    cancelReason: null,
    version: 1,
    paymentOption: 'online',
    charge: c,
    pricedOn: '2026-12-01',
  };
}

const inTx = <T>(
  tenantId: string,
  propertyId: string,
  fn: (r: { bookings: DrizzleBookingRepository; payments: DrizzleBookingPaymentRepository }) => Promise<T>,
) =>
  withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) =>
    fn({
      bookings: new DrizzleBookingRepository(tx.db, tenantId, propertyId, null, ids),
      payments: new DrizzleBookingPaymentRepository(tx.db, tenantId, propertyId, null),
    }),
  );

async function stored(status: BookingState = 'confirmed', startsAt = START, tenantId = ids.next()) {
  const propertyId = ids.next();
  const amenityId = await seedAmenity(tenantId, propertyId);
  const booking = paid(tenantId, propertyId, amenityId, status, startsAt);
  await inTx(tenantId, propertyId, ({ bookings }) => bookings.insert(booking));
  return { tenantId, propertyId, amenityId, booking };
}

const SPLIT = { feeMinor: 75_000n, taxMinor: 13_500n, depositMinor: 500_000n };

const asApp = async (tenantId: string, propertyId: string, sql: string, params: unknown[]) => {
  try {
    await withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) => tx.client.query(sql, params));
    return null;
  } catch (e) {
    const x = e as { code?: string; cause?: { code?: string } };
    return x.code ?? x.cause?.code ?? 'unknown';
  }
};
const asOwner = async (sql: string, params: unknown[]) => {
  try {
    await db.superPool.query(sql, params);
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? 'unknown';
  }
};

const UP = { feeMinor: 150_000n, taxMinor: 27_000n, depositMinor: 500_000n, roundOffMinor: 29n };

async function fullBasis(
  split: Booking['refundSplit'],
  refund: bigint,
  status: 'cancelled' | 'rejected' = 'cancelled',
) {
  const s = await stored(status === 'rejected' ? 'pending_approval' : 'confirmed');
  const next: Booking = {
    ...s.booking,
    status,
    version: 2,
    refundMinor: refund,
    refundSplit: split,
    cancelInitiator: status === 'cancelled' ? 'property' : null,
  };
  const written = await inTx(s.tenantId, s.propertyId, ({ bookings }) => bookings.update(next, 1, NOW));
  return { ...s, written };
}

describe('OQ-268 (R21) the round-off of a full-basis refund on the booking (migration 0103)', () => {
  it('OQ-268: a property cancellation writes the round-off beside the split; get reads it back', async () => {
    const s = await fullBasis(UP, 677_029n);
    expect(s.written).toBe(true);
    const read = await inTx(s.tenantId, s.propertyId, ({ bookings }) => bookings.get(s.booking.id));
    expect(read).toMatchObject({ refundMinor: 677_029n, refundSplit: UP });
    const { rows } = await db.superPool.query(
      `SELECT refund_minor::text AS r, refund_round_off_minor::text AS ro FROM bookings.booking WHERE id = $1`,
      [s.booking.id],
    );
    expect(rows[0]).toEqual({ r: '677029', ro: '29' });
  });

  it('OQ-268: a negative round-off of a rejection is written and read back', async () => {
    const split = { feeMinor: 150_000n, taxMinor: 27_000n, depositMinor: 500_000n, roundOffMinor: -35n };
    const s = await fullBasis(split, 676_965n, 'rejected');
    expect(s.written).toBe(true);
    const read = await inTx(s.tenantId, s.propertyId, ({ bookings }) => bookings.get(s.booking.id));
    expect(read?.refundSplit).toEqual(split);
  });

  it('OQ-268: a split without a round-off stores none (NULL) and reads back without roundOffMinor', async () => {
    const split = { feeMinor: 75_000n, taxMinor: 13_500n, depositMinor: 500_000n };
    const s = await fullBasis(split, 588_500n);
    const read = await inTx(s.tenantId, s.propertyId, ({ bookings }) => bookings.get(s.booking.id));
    expect(read?.refundSplit).toEqual(split);
    const { rows } = await db.superPool.query(
      `SELECT refund_round_off_minor AS ro FROM bookings.booking WHERE id = $1`,
      [s.booking.id],
    );
    expect(rows[0]).toEqual({ ro: null });
  });

  it('OQ-268 / BR-MNY-03: the round-off sums with the split, exists only with it, stays within -50..50 and never changes once recorded', async () => {
    const a = await stored('confirmed');
    for (const set of [
      // Does not sum (the round-off left out of refund_minor).
      `status = 'cancelled', refund_minor = 677000, refund_fee_minor = 150000, refund_tax_minor = 27000,
       refund_deposit_minor = 500000, refund_round_off_minor = 29`,
      // A round-off without a split.
      `status = 'cancelled', refund_minor = 0, refund_round_off_minor = 29`,
      // Out of range.
      `status = 'cancelled', refund_minor = 677051, refund_fee_minor = 150000, refund_tax_minor = 27000,
       refund_deposit_minor = 500000, refund_round_off_minor = 51`,
    ])
      expect(
        await asApp(a.tenantId, a.propertyId, `UPDATE bookings.booking SET ${set} WHERE id = $1`, [a.booking.id]),
      ).toBe('23514');
    const s = await fullBasis(UP, 677_029n);
    for (const set of [
      'refund_round_off_minor = 28, refund_minor = 677028',
      'refund_round_off_minor = NULL, refund_minor = 677000',
    ]) {
      expect(
        await asApp(s.tenantId, s.propertyId, `UPDATE bookings.booking SET ${set} WHERE id = $1`, [s.booking.id]),
      ).toBe('23514');
      expect(await asOwner(`UPDATE bookings.booking SET ${set} WHERE id = $1`, [s.booking.id])).toBe('23514');
    }
  });

  it('BR-BKG-05 (mutant M6): a negative fee part is refused even when the parts still sum to the refund', async () => {
    const a = await stored('confirmed');
    expect(
      await asApp(
        a.tenantId,
        a.propertyId,
        `UPDATE bookings.booking SET status = 'cancelled', refund_minor = 677000, refund_fee_minor = -1,
                refund_tax_minor = 27001, refund_deposit_minor = 650000 WHERE id = $1`,
        [a.booking.id],
      ),
    ).toBe('23514');
    expect(
      await asApp(
        a.tenantId,
        a.propertyId,
        `UPDATE bookings.booking SET status = 'cancelled', refund_minor = 677000, refund_fee_minor = 177001,
                refund_tax_minor = 0, refund_deposit_minor = -1 WHERE id = $1`,
        [a.booking.id],
      ),
    ).toBe('23514');
  });
});

describe('OQ-222 (F8) the sweep claim requires the charge snapshot', () => {
  it('OQ-222: a batch of `limit` free pending bookings started earlier never hides a paid one: only paid bookings with a snapshot are claimed', async () => {
    const tenantId = ids.next();
    const limit = 3;
    const free: string[] = [];
    for (let i = 0; i < limit; i += 1) {
      const f = await stored('pending_approval', new Date(NOW.getTime() - (10 - i) * 3_600_000), tenantId);
      free.push(f.booking.id);
    }
    await db.superPool.query(`ALTER TABLE bookings.booking DISABLE TRIGGER USER`);
    try {
      await db.superPool.query(
        `UPDATE bookings.booking SET payment_option = NULL, charge_head_id = NULL, tax_rate_bp = NULL, hsn_sac = NULL,
                line_description = NULL, round_off_enabled = NULL, collecting_entity_id = NULL, priced_on = NULL,
                fee_minor = 0, tax_minor = 0, deposit_minor = 0, total_minor = NULL WHERE id = ANY($1::uuid[])`,
        [free],
      );
    } finally {
      await db.superPool.query(`ALTER TABLE bookings.booking ENABLE TRIGGER USER`);
    }
    const paidDue = await stored('pending_approval', new Date(NOW.getTime() - 3_600_000), tenantId);
    const claim = () =>
      withTenantTransaction(db.appPool, { tenantId }, (tx) =>
        bookingJobTxOn(tx, tenantId, { kek: KEK, ids, clock: { now: () => NOW } }).pendingStarts!.claimStarted(
          NOW,
          limit,
        ),
      );
    expect((await claim()).map((b) => b.id)).toEqual([paidDue.booking.id]);
    const sql = await withTenantTransaction(db.appPool, { tenantId }, async (tx) => {
      const { rows } = await tx.client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM bookings.booking
          WHERE status = 'pending_approval' AND payment_option IS NOT NULL AND starts_at <= $1
            AND (total_minor IS NULL OR collecting_entity_id IS NULL)`,
        [NOW],
      );
      return rows[0]!.n;
    });
    // The 0092 snapshot check makes a paid row without its snapshot impossible: the old and the new predicates agree.
    expect(sql).toBe('0');
  });
});
