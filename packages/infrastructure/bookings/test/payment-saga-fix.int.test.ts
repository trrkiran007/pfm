import type { Booking, BookingChargeSnapshot } from '@propsquare/domain-bookings';
import type { BookingPaymentRow } from '@propsquare/application-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingPaymentRepository, DrizzleBookingRepository } from '../src/repositories';
import { PgBookingsUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 4 fix pass over PostgreSQL (migration 0100; owner ruling R14, OQ-253, fix F13): the booking guard lets exactly one
 * more change through: the payment option of a held booking between online and account_credit while no booking_payment row
 * exists for it, through `switchPaymentOption` (only the option and the version move); every other option change, a change of
 * a booking that is not held, or with a decision recorded is refused (check_violation) for every role. The bookings outbox
 * checks the new payment-reversed type strictly. Earlier slice 4 header (migration 0094; BR-BKG-03, OQ-216, OQ-217, OQ-226, NFR-08). `bookings.booking_payment` keeps one
 * decision per payment id (unique) and one per credit reservation, append-only for ps_app, under forced RLS with the tenant and
 * the restrictive property policy. The booking repository stamps `payment_reversed_at` (the guard leaves it writable), reads it
 * back, and `overlapping` names each booking's id (the late slot re-check excludes the booking itself). The bookings outbox
 * checks the producer contract of the widened I3 types (a system cancellation names its system reason). Synthetic values only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const START = new Date('2026-12-14T04:30:00Z');
const END = new Date('2026-12-14T05:30:00Z');
const NOW = new Date('2026-12-01T04:30:00Z');
const KEK = Buffer.alloc(32, 4);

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
  feeMinor: 100_000n,
  taxMinor: 18_000n,
  depositMinor: 100_000n,
  roundOffMinor: 0n,
  totalMinor: 218_000n,
});

function paidHold(tenantId: string, propertyId: string, amenityId: string): Booking {
  const c = charge();
  return {
    id: ids.next(),
    tenantId,
    propertyId,
    amenityId,
    unitId: ids.next(),
    memberId: ids.next(),
    startsAt: START,
    endsAt: END,
    blockedUntil: END,
    headCount: 1,
    exclusive: true,
    status: 'held',
    holdExpiresAt: new Date(NOW.getTime() + 10 * 60_000),
    feeMinor: c.feeMinor,
    taxMinor: c.taxMinor,
    depositMinor: c.depositMinor,
    refundMinor: 0n,
    currency: 'INR',
    termsHash: 'b'.repeat(64),
    canonicalTerms: '{"v":2}',
    amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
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

async function storedHold() {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const amenityId = await seedAmenity(tenantId, propertyId);
  const booking = paidHold(tenantId, propertyId, amenityId);
  await inTx(tenantId, propertyId, ({ bookings }) => bookings.insert(booking));
  return { tenantId, propertyId, amenityId, booking };
}

const decision = (bookingId: string, over: Partial<BookingPaymentRow> = {}): BookingPaymentRow => ({
  id: ids.next(),
  bookingId,
  paymentId: ids.next(),
  reservationId: null,
  accountId: ids.next(),
  amountMinor: 218_000n,
  source: 'online',
  outcome: 'confirmed',
  reason: null,
  ...over,
});

const asApp = async (tenantId: string, propertyId: string, sql: string, params: unknown[]) => {
  try {
    await withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) => tx.client.query(sql, params));
    return null;
  } catch (e) {
    const x = e as { code?: string; cause?: { code?: string } };
    return x.code ?? x.cause?.code ?? 'unknown';
  }
};
const optionOf = async (id: string) =>
  (await db.superPool.query(`SELECT payment_option, version FROM bookings.booking WHERE id = $1`, [id])).rows[0];

describe('R14 / OQ-253 / F13 the guarded payment option switch (migration 0100)', () => {
  it('R14: a held booking switches online -> account_credit -> online through switchPaymentOption; only the option and version move', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const next = { ...booking, paymentOption: 'account_credit' as const, version: 2 };
    expect(await inTx(tenantId, propertyId, ({ bookings }) => bookings.switchPaymentOption(next, 1))).toBe(true);
    expect(await optionOf(booking.id)).toEqual({ payment_option: 'account_credit', version: 2 });
    const read = await inTx(tenantId, propertyId, ({ bookings }) => bookings.get(booking.id));
    expect(read).toMatchObject({
      paymentOption: 'account_credit',
      charge: booking.charge,
      holdExpiresAt: booking.holdExpiresAt,
    });
    expect(
      await inTx(tenantId, propertyId, ({ bookings }) =>
        bookings.switchPaymentOption({ ...next, paymentOption: 'online', version: 3 }, 1),
      ),
    ).toBe(false);
    expect(
      await inTx(tenantId, propertyId, ({ bookings }) =>
        bookings.switchPaymentOption({ ...next, paymentOption: 'online', version: 3 }, 2),
      ),
    ).toBe(true);
    expect(await optionOf(booking.id)).toEqual({ payment_option: 'online', version: 3 });
  });

  it('R14 / BR-BKG-08: any other option change, a booking not held, or one with a decision recorded stays refused for every role', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    for (const option of ['offline', 'add_to_invoice'])
      expect(
        await asApp(tenantId, propertyId, `UPDATE bookings.booking SET payment_option = $2 WHERE id = $1`, [
          booking.id,
          option,
        ]),
      ).toBe('23514');
    expect(
      await asApp(
        tenantId,
        propertyId,
        `UPDATE bookings.booking SET payment_option = 'account_credit', fee_minor = 1 WHERE id = $1`,
        [booking.id],
      ),
    ).toBe('23514');
    const confirmed = await storedHold();
    await db.superPool.query(`UPDATE bookings.booking SET status = 'expired' WHERE id = $1`, [confirmed.booking.id]);
    expect(
      await asApp(
        confirmed.tenantId,
        confirmed.propertyId,
        `UPDATE bookings.booking SET payment_option = 'account_credit' WHERE id = $1`,
        [confirmed.booking.id],
      ),
    ).toBe('23514');
    const decided = await storedHold();
    await inTx(decided.tenantId, decided.propertyId, ({ payments }) =>
      payments.insert(
        decision(decided.booking.id, { outcome: 'unplaced', reason: 'payment_reversed', amountMinor: 0n }),
      ),
    );
    expect(
      await inTx(decided.tenantId, decided.propertyId, ({ bookings }) =>
        bookings
          .switchPaymentOption({ ...decided.booking, paymentOption: 'account_credit', version: 2 }, 1)
          .catch((e: { code?: string; cause?: { code?: string } }) => e.code ?? e.cause?.code ?? 'unknown'),
      ),
    ).toBe('23514');
    expect(
      (
        await db.superPool.query(`SELECT 1 FROM bookings.booking WHERE id = $1 AND payment_option = 'online'`, [
          decided.booking.id,
        ])
      ).rows,
    ).toHaveLength(1);
  });

  it('R14: a superuser is refused too (the guard is a trigger, not a grant)', async () => {
    const { booking } = await storedHold();
    let code: string | null = null;
    try {
      await db.superPool.query(`UPDATE bookings.booking SET payment_option = 'offline' WHERE id = $1`, [booking.id]);
    } catch (e) {
      code = (e as { code?: string }).code ?? 'unknown';
    }
    expect(code).toBe('23514');
  });
});
