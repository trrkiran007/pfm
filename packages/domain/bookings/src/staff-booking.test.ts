import { describe, expect, it } from 'vitest';
import {
  bookingRefund,
  createBooking,
  decidePaymentArrival,
  type ArrivalSource,
  type ArrivingPayment,
  type Booking,
  type BookingChargeSnapshot,
  type HoldPayment,
  type NewBookingInput,
} from './index';

/**
 * I6 slice 6 domain (BKG-06, OQ-214, OQ-215, OQ-216, OQ-244, BR-BKG-05). Staff book on behalf of a member and take the payment
 * offline or add the fee to the next invoice: both open a hold (the slot is kept while Receivables records the money or the
 * charge), then confirm through the payment-arrival table. Consumers keep the interim refusal for those two options; staff keep it
 * for online and account credit. An offline payment decides like a payment (a lapsed hold confirms late only on a free slot); an
 * add-to-invoice charge confirms only a live hold (no money moved, so nothing is late). An add-to-invoice booking still pending
 * approval has received nothing: its refund is 0. Pure; the clock is a parameter. Synthetic values.
 */
const HEAD = '0195f3a0-0000-7000-8000-0000000006c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000006e1';
const NOW = new Date('2026-12-01T04:30:00Z');
const MINUTE = 60_000;
const START = new Date('2026-12-14T04:30:00Z');
const ids = {
  id: '0195f3a0-0000-7000-8000-000000000601',
  tenantId: '0195f3a0-0000-7000-8000-0000000006aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000006bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000006cc',
  unitId: '0195f3a0-0000-7000-8000-0000000006dd',
  memberId: '0195f3a0-0000-7000-8000-0000000006ee',
};

const CHARGE: BookingChargeSnapshot = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: ENTITY,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
};

const pay = (option: HoldPayment['option']): HoldPayment => ({
  option,
  charge: CHARGE,
  pricedOn: '2026-12-01',
  now: NOW,
  holdMinutes: 10,
});

const input = (over: Partial<NewBookingInput> = {}): NewBookingInput => ({
  ...ids,
  startsAt: START,
  endsAt: new Date(START.getTime() + 60 * MINUTE),
  blockedUntil: new Date(START.getTime() + 60 * MINUTE),
  headCount: 1,
  exclusive: true,
  approvalMode: 'auto_confirm',
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  totalMinor: 677_000n,
  currency: 'INR',
  termsHash: 'b'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: [
    { hoursBefore: 48, refundPercent: 100 },
    { hoursBefore: 0, refundPercent: 0 },
  ],
  createdByKind: 'staff',
  payment: pay('offline'),
  ...over,
});

const held = (option: 'offline' | 'add_to_invoice', over: Partial<Booking> = {}): Booking => {
  const r = createBooking(input({ payment: pay(option) }));
  if (!r.ok) throw new Error(`fixture: ${r.error.code}`);
  return { ...r.value, ...over };
};

describe('BKG-06 / OQ-214 / OQ-215 staff open a hold for an offline or add-to-invoice booking', () => {
  it.each(['offline', 'add_to_invoice'] as const)(
    'BKG-06: staff naming %s get a hold until the injected clock plus the hold minutes, with the priced snapshot',
    (option) => {
      const r = createBooking(input({ payment: pay(option) }));
      expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
      if (!r.ok) return;
      expect(r.value).toMatchObject({
        status: 'held',
        paymentOption: option,
        createdByKind: 'staff',
        holdExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
        charge: CHARGE,
        pricedOn: '2026-12-01',
      });
    },
  );

  it.each(['offline', 'add_to_invoice'] as const)(
    'BKG-06 / OQ-40: a consumer naming %s keeps the interim 422 PAID_BOOKING_NOT_AVAILABLE (staff options only)',
    (option) => {
      const r = createBooking(input({ createdByKind: 'consumer', payment: pay(option) }));
      expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
    },
  );

  it.each(['online', 'account_credit'] as const)(
    'OQ-40: staff naming %s keep the interim refusal (the booker pays those)',
    (option) => {
      const r = createBooking(input({ payment: pay(option) }));
      expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
    },
  );
});

const PAID: ArrivingPayment = { amountMinor: 677_000n, realisation: 'final', captureReview: false };
const decide = (b: Booking, source: ArrivalSource, over: Record<string, unknown> = {}) =>
  decidePaymentArrival({ booking: b, payment: PAID, alreadyPaid: false, slot: 'free', now: NOW, source, ...over });
const approval = { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'staff_approval' } as const;

describe('BKG-06 / OQ-216 the arrival table for staff options', () => {
  it.each(['offline', 'add_to_invoice'] as const)('BKG-06: %s confirms a live hold', (source) => {
    const d = decide(held(source), source);
    expect(d.kind).toBe('confirm');
    expect(d.kind === 'confirm' && d.booking.status).toBe('confirmed');
    expect(d.kind === 'confirm' && d.late).toBe(false);
  });

  it.each(['offline', 'add_to_invoice'] as const)(
    'BKG-06 / I3 staff rule: %s on a staff-approval amenity waits for approval',
    (source) => {
      const d = decide(held(source, { amenitySnapshot: approval }), source);
      expect(d.kind === 'confirm' && d.booking.status).toBe('pending_approval');
    },
  );

  it('BKG-06 / BR-BKG-03: an offline payment on a lapsed hold confirms late only on a free slot; else it is unplaced', () => {
    const lapsed = held('offline', { holdExpiresAt: new Date(NOW.getTime() - MINUTE) });
    expect(decide(lapsed, 'offline')).toMatchObject({ kind: 'confirm', late: true });
    expect(decide(lapsed, 'offline', { slot: 'slot_taken' })).toEqual({ kind: 'unplaced', outcome: 'slot_taken' });
    expect(decide(held('offline', { status: 'expired' }), 'offline', { slot: 'capacity_full' })).toEqual({
      kind: 'unplaced',
      outcome: 'capacity_full',
    });
  });

  it('OQ-215: an add-to-invoice charge never confirms a lapsed or expired hold (nothing was paid): refused hold_expired', () => {
    const lapsed = held('add_to_invoice', { holdExpiresAt: new Date(NOW.getTime() - MINUTE) });
    expect(decide(lapsed, 'add_to_invoice')).toEqual({ kind: 'refused', reason: 'hold_expired' });
    expect(decide(held('add_to_invoice', { status: 'expired' }), 'add_to_invoice')).toEqual({
      kind: 'refused',
      reason: 'hold_expired',
    });
  });

  it('OQ-216: money of another option never confirms (an offline payment for an add-to-invoice hold and the reverse)', () => {
    expect(decide(held('add_to_invoice'), 'offline')).toEqual({ kind: 'unplaced', outcome: 'booking_closed' });
    expect(decide(held('offline'), 'add_to_invoice')).toEqual({ kind: 'unplaced', outcome: 'booking_closed' });
    expect(decide(held('offline'), 'online')).toEqual({ kind: 'unplaced', outcome: 'booking_closed' });
  });

  it('BKG-06: an offline amount other than the snapshot total (a part payment) is unplaced amount_mismatch', () => {
    expect(decide(held('offline'), 'offline', { payment: { ...PAID, amountMinor: 600_000n } })).toEqual({
      kind: 'unplaced',
      outcome: 'amount_mismatch',
    });
  });
});

describe('BR-BKG-05 / OQ-244 / OQ-210 refunds of staff-option bookings', () => {
  it('OQ-244: an add-to-invoice booking still pending approval was never invoiced: a rejection or cancellation refunds 0', () => {
    const pending = held('add_to_invoice', { status: 'pending_approval', amenitySnapshot: approval });
    for (const action of ['reject', 'cancel'] as const) {
      const r = bookingRefund(pending, { action, initiator: action === 'reject' ? 'staff' : 'consumer', now: NOW });
      expect(r).toMatchObject({ totalMinor: 0n, basis: 'unpaid', feeMinor: 0n, taxMinor: 0n, depositMinor: 0n });
    }
  });

  it('OQ-210: a confirmed add-to-invoice booking refunds by its tiers (Receivables applies it to the open invoice first)', () => {
    const confirmed = held('add_to_invoice', { status: 'confirmed', holdExpiresAt: null });
    const r = bookingRefund(confirmed, { action: 'cancel', initiator: 'consumer', now: NOW });
    expect(r).toMatchObject({ basis: 'tier', percent: 100, totalMinor: 677_000n });
  });

  it('BR-BKG-05: an offline-paid booking pending approval refunds in full, as any paid pending booking (OQ-270)', () => {
    const pending = held('offline', { status: 'pending_approval', amenitySnapshot: approval });
    const r = bookingRefund(pending, { action: 'reject', initiator: 'staff', now: NOW });
    expect(r).toMatchObject({ basis: 'full', totalMinor: 677_000n });
  });
});
