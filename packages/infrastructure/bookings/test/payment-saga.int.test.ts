import type { Booking, BookingChargeSnapshot } from '@propsquare/domain-bookings';
import type { BookingPaymentRow } from '@propsquare/application-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingPaymentRepository, DrizzleBookingRepository } from '../src/repositories';
import { PgBookingsUnitOfWork } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 4 over PostgreSQL (migration 0094; BR-BKG-03, OQ-216, OQ-217, OQ-226, NFR-08). `bookings.booking_payment` keeps one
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

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { code?: string; cause?: { code?: string } };
    return x.code ?? x.cause?.code ?? 'unknown';
  }
};

describe('OQ-216 bookings.booking_payment: one decision per payment (migration 0094)', () => {
  it('OQ-216: a decision is written and read back by payment and by booking as ps_app under RLS', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const row = decision(booking.id);
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(row));
    expect(await inTx(tenantId, propertyId, ({ payments }) => payments.forPayment(row.paymentId!))).toEqual(row);
    expect(await inTx(tenantId, propertyId, ({ payments }) => payments.ofBooking(booking.id))).toEqual([row]);
    expect(await inTx(tenantId, propertyId, ({ payments }) => payments.forPayment(ids.next()))).toBeNull();
  });

  it('OQ-216: a second decision for the same payment id is refused by the database (unique), whatever the booking', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const row = decision(booking.id);
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(row));
    expect(
      await codeOf(inTx(tenantId, propertyId, ({ payments }) => payments.insert({ ...row, id: ids.next() }))),
    ).toBe('23505');
  });

  it('OQ-213: an account-credit decision names its reservation and no payment; the shape is checked both ways', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const credit = decision(booking.id, { paymentId: null, reservationId: ids.next(), source: 'account_credit' });
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(credit));
    expect(await inTx(tenantId, propertyId, ({ payments }) => payments.ofBooking(booking.id))).toEqual([credit]);
    expect(
      await codeOf(
        inTx(tenantId, propertyId, ({ payments }) =>
          payments.insert(decision(booking.id, { paymentId: null, source: 'online' })),
        ),
      ),
    ).toBe('23514');
    expect(
      await codeOf(
        inTx(tenantId, propertyId, ({ payments }) =>
          payments.insert(decision(booking.id, { outcome: 'unplaced', reason: null })),
        ),
      ),
    ).toBe('23514');
  });

  it('BR-MNY-03: a decision is append-only for ps_app (no update, no delete)', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const row = decision(booking.id);
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(row));
    for (const sql of [
      `UPDATE bookings.booking_payment SET outcome = 'unplaced', reason = 'slot_taken' WHERE id = $1`,
      `DELETE FROM bookings.booking_payment WHERE id = $1`,
    ])
      expect(
        await codeOf(
          withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) => tx.client.query(sql, [row.id])),
        ),
        sql,
      ).toBe('42501');
  });

  it('NFR-08: another tenant or another property reads no decision; RLS is enabled and forced', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const row = decision(booking.id);
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(row));
    expect(await inTx(ids.next(), propertyId, ({ payments }) => payments.forPayment(row.paymentId!))).toBeNull();
    expect(await inTx(tenantId, ids.next(), ({ payments }) => payments.ofBooking(booking.id))).toEqual([]);
    const [rls] = (
      await db.superPool.query(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'bookings.booking_payment'::regclass`,
      )
    ).rows;
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });
});

describe('OQ-217 / OQ-09 the booking repository for the saga', () => {
  it('OQ-217: payment_reversed_at is written by a lifecycle update and read back; the snapshot guard does not refuse it', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const confirmed: Booking = { ...booking, status: 'confirmed', version: 2 };
    expect(await inTx(tenantId, propertyId, ({ bookings }) => bookings.update(confirmed, 1, NOW))).toBe(true);
    const flagged: Booking = { ...confirmed, paymentReversedAt: NOW, version: 3 };
    expect(await inTx(tenantId, propertyId, ({ bookings }) => bookings.update(flagged, 2, NOW))).toBe(true);
    const read = await inTx(tenantId, propertyId, ({ bookings }) => bookings.get(booking.id));
    expect(read?.paymentReversedAt?.toISOString()).toBe(NOW.toISOString());
    expect(read?.status).toBe('confirmed');
  });

  it('OQ-09: an expired hold moves to confirmed under the exclusion constraint when its slot is free', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const expired: Booking = { ...booking, status: 'expired', version: 2 };
    expect(await inTx(tenantId, propertyId, ({ bookings }) => bookings.update(expired, 1, NOW))).toBe(true);
    const late: Booking = { ...expired, status: 'confirmed', version: 3 };
    expect(await inTx(tenantId, propertyId, ({ bookings }) => bookings.update(late, 2, NOW))).toBe(true);
  });

  it('OQ-09: overlapping names each booking id, so a late re-check leaves the booking itself out', async () => {
    const { tenantId, propertyId, amenityId, booking } = await storedHold();
    const found = await inTx(tenantId, propertyId, ({ bookings }) => bookings.overlapping(amenityId, START, END));
    expect(found.map((b) => b.id)).toEqual([booking.id]);
  });
});

describe('OQ-226 / OQ-224 the bookings outbox checks the producer contract of the widened I3 types', () => {
  const uow = () => new PgBookingsUnitOfWork({ pool: db.appPool, kek: KEK, ids, clock: { now: () => NOW } });

  it('OQ-224: a system cancellation with systemReason payment_reversed and no initiator is appended', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    await uow().run({ tenantId, propertyId, userId: null }, (tx) =>
      tx.outbox.append({
        type: 'bookings.booking.cancelled.v1',
        tenantId,
        propertyId,
        aggregateId: booking.id,
        payload: {
          bookingId: booking.id,
          amenityId: booking.amenityId,
          memberId: booking.memberId,
          unitId: booking.unitId,
          startsAt: START.toISOString(),
          endsAt: END.toISOString(),
          headCount: 1,
          status: 'cancelled',
          createdByKind: 'consumer',
          cancelInitiator: null,
          refundMinor: '0',
          systemReason: 'payment_reversed',
        },
      }),
    );
    const { rows } = await db.superPool.query(
      `SELECT count(*)::int AS n FROM bookings.outbox_event WHERE aggregate_id = $1`,
      [booking.id],
    );
    expect(rows[0].n).toBe(1);
  });

  it('OQ-226: a confirmed payload with half its charge facts is refused before it is written', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    await expect(
      uow().run({ tenantId, propertyId, userId: null }, (tx) =>
        tx.outbox.append({
          type: 'bookings.booking.confirmed.v1',
          tenantId,
          propertyId,
          aggregateId: booking.id,
          payload: {
            bookingId: booking.id,
            amenityId: booking.amenityId,
            memberId: booking.memberId,
            unitId: booking.unitId,
            startsAt: START.toISOString(),
            endsAt: END.toISOString(),
            headCount: 1,
            status: 'confirmed',
            createdByKind: 'consumer',
            feeMinor: '100000',
          },
        }),
      ),
    ).rejects.toThrow(/producer contract/);
  });
});
