import type { Booking, BookingChargeSnapshot, BookingState } from '@propsquare/domain-bookings';
import type { BookingPaymentRow } from '@propsquare/application-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingPaymentRepository, DrizzleBookingRepository } from '../src/repositories';
import { bookingJobTxOn } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 5 over PostgreSQL (migration 0101; BR-BKG-05, OQ-209, OQ-222, BR-MNY-03, NFR-08). The refund split of a cancelled or
 * rejected paid booking (fee, tax, deposit) is written with the transition and read back; it sums to `refund_minor`, exists all or
 * none and only on a cancelled or rejected booking (checks); once written, the refund (total and split) never changes, for every
 * role (the booking guard, a trigger). The OQ-222 sweep's job repositories: only paid bookings still pending approval whose start
 * has passed are claimed (FOR UPDATE SKIP LOCKED, tenant-scoped by RLS), the rejection with its split is written optimistically,
 * and the payment decisions of a booking are read across the tenant's properties. Synthetic values only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const START = new Date('2026-12-14T04:30:00Z');
const END = new Date('2026-12-14T05:30:00Z');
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

async function cancelled() {
  const s = await stored('confirmed');
  const next: Booking = {
    ...s.booking,
    status: 'cancelled',
    version: 2,
    refundMinor: 588_500n,
    refundSplit: SPLIT,
    cancelInitiator: 'consumer',
  };
  expect(await inTx(s.tenantId, s.propertyId, ({ bookings }) => bookings.update(next, 1, NOW))).toBe(true);
  return s;
}

describe('BR-BKG-05 / OQ-209 the refund split on the booking (migration 0101)', () => {
  it('BR-BKG-05: a cancellation writes the refund and its split; get reads them back', async () => {
    const s = await cancelled();
    const read = await inTx(s.tenantId, s.propertyId, ({ bookings }) => bookings.get(s.booking.id));
    expect(read).toMatchObject({ status: 'cancelled', refundMinor: 588_500n, refundSplit: SPLIT });
    const { rows } = await db.superPool.query(
      `SELECT refund_minor::text AS r, refund_fee_minor::text AS f, refund_tax_minor::text AS t,
              refund_deposit_minor::text AS d FROM bookings.booking WHERE id = $1`,
      [s.booking.id],
    );
    expect(rows[0]).toEqual({ r: '588500', f: '75000', t: '13500', d: '500000' });
  });

  it('BR-BKG-05: a booking with no refund recorded reads refundSplit null', async () => {
    const s = await stored('confirmed');
    const read = await inTx(s.tenantId, s.propertyId, ({ bookings }) => bookings.get(s.booking.id));
    expect(read?.refundSplit ?? null).toBeNull();
  });

  it('BR-MNY-03: once recorded the refund never changes (total or any part), for ps_app and for the owner', async () => {
    const s = await cancelled();
    for (const set of [
      'refund_minor = 1',
      'refund_fee_minor = 0, refund_minor = 513500',
      'refund_tax_minor = 0, refund_minor = 575000',
      'refund_deposit_minor = 0, refund_minor = 88500',
      'refund_fee_minor = NULL, refund_tax_minor = NULL, refund_deposit_minor = NULL',
    ]) {
      expect(
        await asApp(s.tenantId, s.propertyId, `UPDATE bookings.booking SET ${set} WHERE id = $1`, [s.booking.id]),
      ).toBe('23514');
      expect(await asOwner(`UPDATE bookings.booking SET ${set} WHERE id = $1`, [s.booking.id])).toBe('23514');
    }
  });

  it('BR-BKG-05: the split sums to the refund, is all or none, and only on a cancelled or rejected booking (checks)', async () => {
    const a = await stored('confirmed');
    // Does not sum to refund_minor.
    expect(
      await asApp(
        a.tenantId,
        a.propertyId,
        `UPDATE bookings.booking SET status = 'cancelled', refund_minor = 10, refund_fee_minor = 1, refund_tax_minor = 1,
                refund_deposit_minor = 1 WHERE id = $1`,
        [a.booking.id],
      ),
    ).toBe('23514');
    // Not all or none.
    expect(
      await asApp(
        a.tenantId,
        a.propertyId,
        `UPDATE bookings.booking SET status = 'cancelled', refund_minor = 1, refund_fee_minor = 1 WHERE id = $1`,
        [a.booking.id],
      ),
    ).toBe('23514');
    // On a booking that is not cancelled or rejected.
    expect(
      await asApp(
        a.tenantId,
        a.propertyId,
        `UPDATE bookings.booking SET refund_minor = 3, refund_fee_minor = 1, refund_tax_minor = 1, refund_deposit_minor = 1
          WHERE id = $1`,
        [a.booking.id],
      ),
    ).toBe('23514');
    // Negative parts.
    expect(
      await asApp(
        a.tenantId,
        a.propertyId,
        `UPDATE bookings.booking SET status = 'cancelled', refund_minor = 1, refund_fee_minor = 2, refund_tax_minor = -1,
                refund_deposit_minor = 0 WHERE id = $1`,
        [a.booking.id],
      ),
    ).toBe('23514');
  });
});

describe('OQ-222 the pending-at-start sweep repositories', () => {
  it('OQ-222: only paid bookings still pending approval whose start has passed are claimed, oldest start first, in the tenant only', async () => {
    const tenantId = ids.next();
    const due = await stored('pending_approval', new Date(NOW.getTime() - 3_600_000), tenantId);
    const atStart = await stored('pending_approval', NOW, tenantId);
    const future = await stored('pending_approval', new Date(NOW.getTime() + 1), tenantId);
    const confirmed = await stored('confirmed', new Date(NOW.getTime() - 3_600_000), tenantId);
    // A free pending booking (no option, no snapshot) keeps the I3 behaviour: never claimed.
    const free = await stored('pending_approval', new Date(NOW.getTime() - 7_200_000), tenantId);
    await db.superPool.query(`ALTER TABLE bookings.booking DISABLE TRIGGER USER`);
    try {
      await db.superPool.query(
        `UPDATE bookings.booking SET payment_option = NULL, charge_head_id = NULL, tax_rate_bp = NULL, hsn_sac = NULL,
                line_description = NULL, round_off_enabled = NULL, collecting_entity_id = NULL, priced_on = NULL,
                fee_minor = 0, tax_minor = 0, deposit_minor = 0, total_minor = 0 WHERE id = $1`,
        [free.booking.id],
      );
    } finally {
      await db.superPool.query(`ALTER TABLE bookings.booking ENABLE TRIGGER USER`);
    }
    const other = await stored('pending_approval', new Date(NOW.getTime() - 3_600_000));
    const claimed = await withTenantTransaction(db.appPool, { tenantId }, (tx) =>
      bookingJobTxOn(tx, tenantId, { kek: KEK, ids, clock: { now: () => NOW } }).pendingStarts!.claimStarted(NOW, 50),
    );
    expect(claimed.map((b) => b.id)).toEqual([due.booking.id, atStart.booking.id]);
    expect(claimed.map((b) => b.id)).not.toContain(future.booking.id);
    expect(claimed.map((b) => b.id)).not.toContain(confirmed.booking.id);
    expect(claimed.map((b) => b.id)).not.toContain(other.booking.id);
  });

  it('OQ-222: the rejection with its split is written optimistically; the payment decisions are read across the tenant properties', async () => {
    const s = await stored('pending_approval', new Date(NOW.getTime() - 60_000));
    const row: BookingPaymentRow = {
      id: ids.next(),
      bookingId: s.booking.id,
      paymentId: ids.next(),
      reservationId: null,
      accountId: ids.next(),
      amountMinor: 677_000n,
      source: 'online',
      outcome: 'pending_approval',
      reason: null,
    };
    await inTx(s.tenantId, s.propertyId, ({ payments }) => payments.insert(row));
    const next: Booking = {
      ...s.booking,
      status: 'rejected',
      version: 2,
      decisionReason: 'not_decided_before_start',
      refundMinor: 677_000n,
      refundSplit: { feeMinor: 150_000n, taxMinor: 27_000n, depositMinor: 500_000n },
    };
    const result = await withTenantTransaction(db.appPool, { tenantId: s.tenantId }, async (tx) => {
      const jtx = bookingJobTxOn(tx, s.tenantId, { kek: KEK, ids, clock: { now: () => NOW } });
      return {
        stale: await jtx.pendingStarts!.update(next, 7, NOW),
        written: await jtx.pendingStarts!.update(next, 1, NOW),
        decisions: await jtx.payments!.ofBooking(s.booking.id),
      };
    });
    expect(result).toEqual({ stale: false, written: true, decisions: [row] });
    const { rows } = await db.superPool.query(
      `SELECT status, version, decision_reason, refund_minor::text AS r, refund_fee_minor::text AS f,
              decided_at IS NOT NULL AS decided FROM bookings.booking WHERE id = $1`,
      [s.booking.id],
    );
    expect(rows[0]).toEqual({
      status: 'rejected',
      version: 2,
      decision_reason: 'not_decided_before_start',
      r: '677000',
      f: '150000',
      decided: true,
    });
  });
});
