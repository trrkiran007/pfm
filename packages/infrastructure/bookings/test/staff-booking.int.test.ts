import type { Booking, BookingChargeSnapshot } from '@propsquare/domain-bookings';
import type { BookingPaymentRow } from '@propsquare/application-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingPaymentRepository, DrizzleBookingRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';

const ids = new UuidV7Generator();
const START = new Date('2026-12-14T04:30:00Z');
const END = new Date('2026-12-14T05:30:00Z');
const NOW = new Date('2026-12-01T04:30:00Z');

/**
 * I6 slice 6 over PostgreSQL (migration 0104; BKG-06, OQ-214, OQ-215, OQ-216, BR-MNY-03, NFR-08). A staff booking stores its hold
 * with the `offline` or `add_to_invoice` option and the staff creator, and its decision in `bookings.booking_payment`: an offline
 * payment names its Receivables payment (one decision per payment, as online), an add-to-invoice charge names neither a payment
 * nor a reservation, and a booking has at most one placing add-to-invoice decision. The shape is checked both ways. Synthetic.
 */
let db: TestDb;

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

function paidHold(
  tenantId: string,
  propertyId: string,
  amenityId: string,
  option: 'offline' | 'add_to_invoice',
): Booking {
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
    createdByKind: 'staff',
    decisionReason: null,
    cancelInitiator: null,
    cancelReason: null,
    version: 1,
    paymentOption: option,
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

async function storedHold(option: 'offline' | 'add_to_invoice') {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const amenityId = await seedAmenity(tenantId, propertyId);
  const booking = paidHold(tenantId, propertyId, amenityId, option);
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
  source: 'offline',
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

describe('BKG-06 a staff hold with a staff option is stored and read back', () => {
  it.each(['offline', 'add_to_invoice'] as const)(
    'BKG-06: a staff %s hold keeps its option, creator and snapshot',
    async (option) => {
      const { tenantId, propertyId, booking } = await storedHold(option);
      const read = await inTx(tenantId, propertyId, ({ bookings }) => bookings.get(booking.id));
      expect(read).toMatchObject({ status: 'held', paymentOption: option, createdByKind: 'staff' });
      expect(read?.charge).toEqual(booking.charge);
    },
  );
});

describe('BKG-06 / OQ-216 the decisions of staff options (migration 0104)', () => {
  it('OQ-214: an offline decision names its payment and no reservation; it is read back by payment and by booking', async () => {
    const { tenantId, propertyId, booking } = await storedHold('offline');
    const row = decision(booking.id);
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(row));
    expect(await inTx(tenantId, propertyId, ({ payments }) => payments.forPayment(row.paymentId!))).toEqual(row);
    expect(await inTx(tenantId, propertyId, ({ payments }) => payments.ofBooking(booking.id))).toEqual([row]);
  });

  it('BR-PAY-02: a second decision for the same offline payment is refused (unique per payment)', async () => {
    const { tenantId, propertyId, booking } = await storedHold('offline');
    const row = decision(booking.id);
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(row));
    expect(
      await codeOf(inTx(tenantId, propertyId, ({ payments }) => payments.insert({ ...row, id: ids.next() }))),
    ).toBe('23505');
  });

  it('OQ-215: an add-to-invoice decision names neither a payment nor a reservation; it is read back', async () => {
    const { tenantId, propertyId, booking } = await storedHold('add_to_invoice');
    const row = decision(booking.id, { paymentId: null, source: 'add_to_invoice' });
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(row));
    expect(await inTx(tenantId, propertyId, ({ payments }) => payments.ofBooking(booking.id))).toEqual([row]);
  });

  it('OQ-216: the shape is checked both ways (offline without a payment, add to invoice with one or with a reservation)', async () => {
    const { tenantId, propertyId, booking } = await storedHold('offline');
    for (const over of [
      { paymentId: null, source: 'offline' },
      { source: 'add_to_invoice' },
      { paymentId: null, reservationId: ids.next(), source: 'add_to_invoice' },
      { reservationId: ids.next(), source: 'offline' },
    ] as Partial<BookingPaymentRow>[])
      expect(
        await codeOf(inTx(tenantId, propertyId, ({ payments }) => payments.insert(decision(booking.id, over)))),
        JSON.stringify(over),
      ).toBe('23514');
  });

  it('OQ-215: a booking has at most one placing add-to-invoice decision (unique); an unplaced one does not count', async () => {
    const { tenantId, propertyId, booking } = await storedHold('add_to_invoice');
    const first = decision(booking.id, { paymentId: null, source: 'add_to_invoice' });
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(first));
    expect(
      await codeOf(
        inTx(tenantId, propertyId, ({ payments }) =>
          payments.insert(
            decision(booking.id, { paymentId: null, source: 'add_to_invoice', outcome: 'pending_approval' }),
          ),
        ),
      ),
    ).toBe('23505');
  });

  it('OQ-216 (fix F13, M4): a decision source outside online, account_credit, offline and add_to_invoice is refused by the source check', async () => {
    const { tenantId, propertyId, booking } = await storedHold('offline');
    // No payment and no reservation, so the shape check alone would admit it: the source check of 0104 is what refuses it.
    const row = decision(booking.id, { paymentId: null, source: 'cheque' as BookingPaymentRow['source'] });
    const refused = await inTx(tenantId, propertyId, ({ payments }) => payments.insert(row)).then(
      () => null,
      (e: unknown) => e as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } },
    );
    expect(refused?.code ?? refused?.cause?.code).toBe('23514');
    expect(refused?.constraint ?? refused?.cause?.constraint).toBe('booking_payment_source_check');
  });

  it('NFR-08: another tenant or another property reads no staff decision', async () => {
    const { tenantId, propertyId, booking } = await storedHold('offline');
    const row = decision(booking.id);
    await inTx(tenantId, propertyId, ({ payments }) => payments.insert(row));
    expect(await inTx(ids.next(), propertyId, ({ payments }) => payments.ofBooking(booking.id))).toEqual([]);
    expect(await inTx(tenantId, ids.next(), ({ payments }) => payments.ofBooking(booking.id))).toEqual([]);
  });
});
