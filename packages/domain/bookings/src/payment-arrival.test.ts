import { describe, expect, it } from 'vitest';
import type { ActiveBooking } from './availability';
import {
  createBooking,
  creditPayableHold,
  decidePaymentArrival,
  decidePaymentReversal,
  lateSlotCheck,
  UNPLACED_OUTCOMES,
  type ArrivingPayment,
  type Booking,
  type BookingChargeSnapshot,
} from './index';

/**
 * I6 slice 4 domain (BR-BKG-03, BKG-04, OQ-09, OQ-212, OQ-213, OQ-216, OQ-217, ADR-0006 steps 4 and 6). The payment-arrival
 * decision table: a verified booking payment confirms a live hold (or moves it to pending approval on a staff-approval amenity);
 * a late one confirms an expired hold only when the slot is free under the amenity lock, the start has not passed and the amount
 * is the booking total; every other case is unplaced with a stable outcome code and the money stays credit. The reversal
 * decision: a held or pending booking is cancelled by the system with refund 0; a confirmed one stays and is flagged. Pure and
 * deterministic: the clock is a parameter. Synthetic values.
 */
const HEAD = '0195f3a0-0000-7000-8000-0000000004c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000004e1';
const NOW = new Date('2026-12-01T04:30:00Z');
const MINUTE = 60_000;
const START = new Date('2026-12-14T04:30:00Z');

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

const held = (over: Partial<Booking> = {}): Booking => ({
  id: '0195f3a0-0000-7000-8000-000000000401',
  tenantId: '0195f3a0-0000-7000-8000-0000000004aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000004bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000004cc',
  unitId: '0195f3a0-0000-7000-8000-0000000004dd',
  memberId: '0195f3a0-0000-7000-8000-0000000004ee',
  startsAt: START,
  endsAt: new Date(START.getTime() + 60 * MINUTE),
  blockedUntil: new Date(START.getTime() + 60 * MINUTE),
  headCount: 1,
  exclusive: true,
  status: 'held',
  holdExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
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
  charge: CHARGE,
  pricedOn: '2026-12-01',
  ...over,
});

const PAID: ArrivingPayment = { amountMinor: 677_000n, realisation: 'final', captureReview: false };
const decide = (over: Partial<Parameters<typeof decidePaymentArrival>[0]> = {}) =>
  decidePaymentArrival({
    booking: held(),
    payment: PAID,
    alreadyPaid: false,
    slot: 'free',
    now: NOW,
    source: 'online',
    ...over,
  });
const lapsed = () => held({ holdExpiresAt: new Date(NOW.getTime() - MINUTE) });
const expired = () => held({ status: 'expired' });
const approval = { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'staff_approval' } as const;

describe('BR-BKG-03 / OQ-216 the payment-arrival decision table (one test per row)', () => {
  it('OQ-216: the outcome codes are the contract codes of bookings.booking.payment-unplaced.v1', () => {
    expect([...UNPLACED_OUTCOMES]).toEqual([
      'booking_not_found',
      'booking_closed',
      'slot_taken',
      'capacity_full',
      'start_passed',
      'amount_mismatch',
      'capture_review',
      'already_paid',
      'not_final',
    ]);
  });

  it('BKG-04: a live hold paid in full is confirmed (not late); the version moves and the hold expiry stays as written', () => {
    const r = decide();
    expect(r.kind).toBe('confirm');
    if (r.kind !== 'confirm') return;
    expect(r.late).toBe(false);
    expect(r.booking.status).toBe('confirmed');
    expect(r.booking.version).toBe(2);
    expect(r.booking.holdExpiresAt).toEqual(held().holdExpiresAt);
  });

  it('BKG-07: a live hold of a staff-approval amenity moves to pending approval', () => {
    const r = decide({ booking: held({ amenitySnapshot: { ...approval } }) });
    expect(r.kind === 'confirm' && r.booking.status).toBe('pending_approval');
  });

  it('BR-BKG-03: a hold lapsed at the decision instant (not yet swept) with its slot free is confirmed late', () => {
    const atExpiry = decide({ booking: held({ holdExpiresAt: NOW }) });
    expect(atExpiry.kind === 'confirm' && atExpiry.late).toBe(true);
    const r = decide({ booking: lapsed() });
    expect(r.kind === 'confirm' && r.booking.status).toBe('confirmed');
    expect(r.kind === 'confirm' && r.late).toBe(true);
  });

  it('BR-BKG-03 / OQ-09: an expired hold with its slot free, before the start, amount equal, is confirmed (payment trigger)', () => {
    const r = decide({ booking: expired() });
    expect(r.kind).toBe('confirm');
    expect(r.kind === 'confirm' && r.booking.status).toBe('confirmed');
    expect(r.kind === 'confirm' && r.late).toBe(true);
  });

  it('BR-BKG-03: a late payment whose exclusive slot was taken is unplaced slot_taken', () => {
    expect(decide({ booking: expired(), slot: 'slot_taken' })).toEqual({ kind: 'unplaced', outcome: 'slot_taken' });
    expect(decide({ booking: lapsed(), slot: 'slot_taken' })).toEqual({ kind: 'unplaced', outcome: 'slot_taken' });
  });

  it('BR-BKG-02: a late payment on a shared amenity with no room left is unplaced capacity_full', () => {
    expect(decide({ booking: expired(), slot: 'capacity_full' })).toEqual({
      kind: 'unplaced',
      outcome: 'capacity_full',
    });
  });

  it('BKG-04: a live hold is never re-checked against the slot (it holds it)', () => {
    expect(decide({ slot: 'slot_taken' }).kind).toBe('confirm');
  });

  it('OQ-216: a payment whose booking does not exist is unplaced booking_not_found', () => {
    expect(decide({ booking: null })).toEqual({ kind: 'unplaced', outcome: 'booking_not_found' });
  });

  it.each(['cancelled', 'rejected'] as const)('OQ-216: a %s booking is unplaced booking_closed', (status) => {
    expect(decide({ booking: held({ status }) })).toEqual({ kind: 'unplaced', outcome: 'booking_closed' });
  });

  it.each(['confirmed', 'pending_approval', 'checked_in', 'completed', 'no_show'] as const)(
    'OQ-142 / OQ-216: a %s booking (already paid) is unplaced already_paid',
    (status) => {
      expect(decide({ booking: held({ status }) })).toEqual({ kind: 'unplaced', outcome: 'already_paid' });
    },
  );

  it('OQ-216: a booking with a payment already decided for it is unplaced already_paid, whatever its status', () => {
    expect(decide({ alreadyPaid: true })).toEqual({ kind: 'unplaced', outcome: 'already_paid' });
  });

  it('OQ-216: an amount other than the booking total is unplaced amount_mismatch (either way)', () => {
    for (const amountMinor of [676_999n, 677_001n])
      expect(decide({ payment: { ...PAID, amountMinor } })).toEqual({ kind: 'unplaced', outcome: 'amount_mismatch' });
  });

  it('OQ-142 / OQ-216: a capture flagged for review is unplaced capture_review', () => {
    expect(decide({ payment: { ...PAID, captureReview: true } })).toEqual({
      kind: 'unplaced',
      outcome: 'capture_review',
    });
  });

  it('OQ-128 / OQ-216: a payment subject to realisation confirms nothing (not_final), checked before anything else of the booking', () => {
    const r = decide({ payment: { ...PAID, realisation: 'subject_to_realisation' } });
    expect(r).toEqual({ kind: 'unplaced', outcome: 'not_final' });
  });

  it('BR-BKG-03: a payment at or after the start is unplaced start_passed, live hold or not', () => {
    expect(decide({ now: START })).toEqual({ kind: 'unplaced', outcome: 'start_passed' });
    expect(decide({ booking: expired(), now: new Date(START.getTime() + 1) })).toEqual({
      kind: 'unplaced',
      outcome: 'start_passed',
    });
  });

  it('OQ-256 / R18: an expired hold of a staff-approval amenity paid late with its slot free, before the start, amount equal, moves to pending approval (payment trigger)', () => {
    const r = decide({ booking: held({ status: 'expired', amenitySnapshot: { ...approval } }) });
    expect(r.kind).toBe('confirm');
    expect(r.kind === 'confirm' && r.booking.status).toBe('pending_approval');
    expect(r.kind === 'confirm' && r.late).toBe(true);
    expect(r.kind === 'confirm' && r.booking.version).toBe(2);
  });

  it('OQ-256 / R18: an expired hold of a staff-approval amenity whose slot was taken, whose start passed or whose amount differs is unplaced', () => {
    const exp = () => held({ status: 'expired', amenitySnapshot: { ...approval } });
    expect(decide({ booking: exp(), slot: 'slot_taken' })).toEqual({ kind: 'unplaced', outcome: 'slot_taken' });
    expect(decide({ booking: exp(), slot: 'capacity_full' })).toEqual({ kind: 'unplaced', outcome: 'capacity_full' });
    expect(decide({ booking: exp(), now: START })).toEqual({ kind: 'unplaced', outcome: 'start_passed' });
    expect(decide({ booking: exp(), payment: { ...PAID, amountMinor: 1n } })).toEqual({
      kind: 'unplaced',
      outcome: 'amount_mismatch',
    });
  });

  it('OQ-213: a payment of another kind than the booking option confirms nothing (booking_closed)', () => {
    expect(decide({ source: 'account_credit' })).toEqual({ kind: 'unplaced', outcome: 'booking_closed' });
    expect(decide({ booking: held({ paymentOption: 'account_credit' }) })).toEqual({
      kind: 'unplaced',
      outcome: 'booking_closed',
    });
    expect(decide({ booking: held({ paymentOption: 'account_credit' }), source: 'account_credit' }).kind).toBe(
      'confirm',
    );
  });

  it('OQ-213 / F1: account credit confirms only a live hold: a lapsed or expired account-credit hold is refused hold_expired, slot free or not', () => {
    const credit = (over: Partial<Booking>) => held({ paymentOption: 'account_credit', ...over });
    for (const booking of [
      credit({ holdExpiresAt: NOW }),
      credit({ holdExpiresAt: new Date(NOW.getTime() - MINUTE) }),
      credit({ status: 'expired' }),
      credit({ status: 'expired', amenitySnapshot: { ...approval } }),
    ])
      for (const slot of ['free', 'slot_taken'] as const)
        expect(decide({ booking, slot, source: 'account_credit' })).toEqual({
          kind: 'refused',
          reason: 'hold_expired',
        });
    const live = decide({ booking: credit({}), source: 'account_credit' });
    expect(live.kind === 'confirm' && live.late).toBe(false);
    const approvalLive = decide({ booking: credit({ amenitySnapshot: { ...approval } }), source: 'account_credit' });
    expect(approvalLive.kind === 'confirm' && approvalLive.booking.status).toBe('pending_approval');
  });

  it('OQ-213 / F1: an account-credit decision keeps the earlier precedence (already paid, closed, amount, start) before hold_expired', () => {
    const credit = (over: Partial<Booking>) => held({ paymentOption: 'account_credit', ...over });
    expect(decide({ booking: credit({ status: 'expired' }), alreadyPaid: true, source: 'account_credit' })).toEqual({
      kind: 'unplaced',
      outcome: 'already_paid',
    });
    expect(decide({ booking: credit({ status: 'cancelled' }), source: 'account_credit' })).toEqual({
      kind: 'unplaced',
      outcome: 'booking_closed',
    });
    expect(
      decide({
        booking: credit({ status: 'expired' }),
        payment: { ...PAID, amountMinor: 1n },
        source: 'account_credit',
      }),
    ).toEqual({ kind: 'unplaced', outcome: 'amount_mismatch' });
    expect(decide({ booking: credit({ status: 'expired' }), now: START, source: 'account_credit' })).toEqual({
      kind: 'unplaced',
      outcome: 'start_passed',
    });
  });

  it('OQ-216: precedence: not found, then realisation, review, already paid, closed, amount, start, slot', () => {
    expect(decide({ booking: null, payment: { ...PAID, realisation: 'subject_to_realisation' } })).toEqual({
      kind: 'unplaced',
      outcome: 'booking_not_found',
    });
    expect(
      decide({ payment: { amountMinor: 1n, realisation: 'subject_to_realisation', captureReview: true } }),
    ).toEqual({ kind: 'unplaced', outcome: 'not_final' });
    expect(decide({ payment: { ...PAID, captureReview: true }, alreadyPaid: true })).toEqual({
      kind: 'unplaced',
      outcome: 'capture_review',
    });
    expect(decide({ booking: held({ status: 'cancelled' }), alreadyPaid: true })).toEqual({
      kind: 'unplaced',
      outcome: 'already_paid',
    });
    expect(decide({ booking: held({ status: 'cancelled' }), payment: { ...PAID, amountMinor: 1n } })).toEqual({
      kind: 'unplaced',
      outcome: 'booking_closed',
    });
    expect(decide({ payment: { ...PAID, amountMinor: 1n }, now: START })).toEqual({
      kind: 'unplaced',
      outcome: 'amount_mismatch',
    });
    expect(decide({ booking: expired(), now: START, slot: 'slot_taken' })).toEqual({
      kind: 'unplaced',
      outcome: 'start_passed',
    });
  });

  it('BR-MNY-01: a free booking (no charge snapshot) is never confirmed by a payment', () => {
    expect(decide({ booking: held({ charge: null, paymentOption: null }) })).toEqual({
      kind: 'unplaced',
      outcome: 'booking_closed',
    });
  });
});

describe('BR-BKG-01 / BR-BKG-02 the slot of a late payment, re-checked under the amenity lock', () => {
  const other = (over: Partial<ActiveBooking> = {}): ActiveBooking => ({
    id: '0195f3a0-0000-7000-8000-000000000499',
    startsAt: START,
    blockedUntil: new Date(START.getTime() + 60 * MINUTE),
    headCount: 1,
    status: 'held',
    holdExpiresAt: new Date(NOW.getTime() + 5 * MINUTE),
    exclusive: true,
    ...over,
  });
  const open = { capacity: 1, open: true };

  it('BR-BKG-01: an exclusive slot with another live hold, pending or confirmed booking is taken; a lapsed or closed one is not', () => {
    for (const status of ['held', 'pending_approval', 'confirmed', 'checked_in'] as const)
      expect(lateSlotCheck(expired(), [other({ status })], open, NOW), status).toBe('slot_taken');
    expect(lateSlotCheck(expired(), [other({ holdExpiresAt: NOW })], open, NOW)).toBe('free');
    for (const status of ['expired', 'cancelled', 'rejected', 'completed', 'no_show'] as const)
      expect(lateSlotCheck(expired(), [other({ status })], open, NOW), status).toBe('free');
  });

  it('BR-BKG-01: the booking itself never takes its own slot; a booking outside its blocked range does not either', () => {
    const self = held({ holdExpiresAt: NOW });
    expect(lateSlotCheck(self, [other({ id: self.id, status: 'held', holdExpiresAt: null })], open, NOW)).toBe('free');
    const after = other({
      startsAt: self.blockedUntil,
      blockedUntil: new Date(self.blockedUntil.getTime() + 60 * MINUTE),
    });
    expect(lateSlotCheck(self, [after], open, NOW)).toBe('free');
  });

  it('BR-BKG-02: a shared slot is full when the other live head counts plus this one exceed the capacity', () => {
    const shared = held({ status: 'expired', exclusive: false, headCount: 2 });
    const one = other({ exclusive: false, headCount: 1 });
    expect(lateSlotCheck(shared, [one], { capacity: 3, open: true }, NOW)).toBe('free');
    expect(
      lateSlotCheck(shared, [one, other({ exclusive: false, headCount: 1 })], { capacity: 3, open: true }, NOW),
    ).toBe('capacity_full');
  });

  it('AMN-09: a slot closed since (amenity not open or a blackout over it) is not free (slot_taken)', () => {
    expect(lateSlotCheck(expired(), [], { capacity: 1, open: false }, NOW)).toBe('slot_taken');
  });
});

describe('OQ-217 the reversal of a booking payment (ADR-0006 step 6)', () => {
  it('OQ-217 / OQ-224: a held or pending booking whose deciding payment is reversed is cancelled by the system, refund 0, no initiator', () => {
    for (const status of ['held', 'pending_approval'] as const) {
      const r = decidePaymentReversal(held({ status }), 'confirmed', NOW);
      expect(r.kind, status).toBe('cancel');
      if (r.kind !== 'cancel') continue;
      expect(r.booking.status).toBe('cancelled');
      expect(r.booking.refundMinor).toBe(0n);
      expect(r.booking.cancelInitiator).toBeNull();
      expect(r.booking.cancelReason).toBeNull();
      expect(r.booking.version).toBe(2);
    }
  });

  it('OQ-217: a confirmed (or later) booking stays as it is, flagged payment reversed at the clock; flagged once', () => {
    for (const status of ['confirmed', 'checked_in', 'completed', 'no_show'] as const) {
      const r = decidePaymentReversal(held({ status }), 'confirmed', NOW);
      expect(r.kind, status).toBe('flag');
      if (r.kind !== 'flag') continue;
      expect(r.booking.status).toBe(status);
      expect(r.booking.paymentReversedAt).toEqual(NOW);
      expect(r.booking.version).toBe(2);
    }
    expect(decidePaymentReversal(held({ status: 'confirmed', paymentReversedAt: NOW }), 'confirmed', NOW)).toEqual({
      kind: 'none',
    });
  });

  it('OQ-217: a payment that confirmed nothing (unplaced, or not decided yet) changes no booking', () => {
    expect(decidePaymentReversal(held(), 'unplaced', NOW)).toEqual({ kind: 'none' });
    expect(decidePaymentReversal(held(), null, NOW)).toEqual({ kind: 'none' });
  });

  it('OQ-217: a closed booking (cancelled, rejected, expired) changes no further', () => {
    for (const status of ['cancelled', 'rejected', 'expired'] as const)
      expect(decidePaymentReversal(held({ status }), 'confirmed', NOW), status).toEqual({ kind: 'none' });
  });
});

describe('OQ-213 pay from account credit: only a live account-credit hold', () => {
  it('OQ-213: a live account-credit hold answers its snapshot total and hold expiry', () => {
    const r = creditPayableHold(held({ paymentOption: 'account_credit' }), NOW);
    expect(r.ok && r.value).toEqual({
      totalMinor: 677_000n,
      collectingEntityId: ENTITY,
      holdExpiresAt: held().holdExpiresAt,
    });
  });

  it('BKG-04: a lapsed or expired account-credit hold is HOLD_EXPIRED (409)', () => {
    for (const b of [
      held({ paymentOption: 'account_credit', holdExpiresAt: new Date(NOW.getTime() + 999) }),
      held({ paymentOption: 'account_credit', status: 'expired' }),
    ]) {
      const r = creditPayableHold(b, NOW);
      expect(!r.ok && r.error.code).toBe('HOLD_EXPIRED');
    }
  });

  it('OQ-213: an online hold or a booking in any other state is INVALID_STATE (409)', () => {
    for (const b of [held(), held({ paymentOption: 'account_credit', status: 'confirmed' })]) {
      const r = creditPayableHold(b, NOW);
      expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    }
  });
});

describe('OQ-213 / BKG-04 a consumer account-credit selection is held like an online one', () => {
  const input = (option: 'online' | 'account_credit', createdByKind: 'consumer' | 'staff' = 'consumer') => ({
    id: '0195f3a0-0000-7000-8000-000000000402',
    tenantId: held().tenantId,
    propertyId: held().propertyId,
    amenityId: held().amenityId,
    unitId: held().unitId,
    memberId: held().memberId,
    startsAt: START,
    endsAt: held().endsAt,
    blockedUntil: held().blockedUntil,
    headCount: 1,
    exclusive: true,
    approvalMode: 'auto_confirm' as const,
    feeMinor: 150_000n,
    taxMinor: 27_000n,
    depositMinor: 500_000n,
    totalMinor: 677_000n,
    currency: 'INR',
    termsHash: 'b'.repeat(64),
    canonicalTerms: '{"v":2}',
    amenitySnapshot: {
      mode: 'exclusive' as const,
      slotMinutes: 60,
      bufferMinutes: 0,
      approvalMode: 'auto_confirm' as const,
    },
    cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
    createdByKind,
    payment: { option, charge: CHARGE, pricedOn: '2026-12-01', now: NOW, holdMinutes: 10 },
  });

  it('OQ-213: account_credit by a consumer is held for the hold minutes with its snapshot and option', () => {
    const r = createBooking(input('account_credit'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.status).toBe('held');
    expect(r.value.paymentOption).toBe('account_credit');
    expect(r.value.holdExpiresAt).toEqual(new Date(NOW.getTime() + 10 * MINUTE));
    expect(r.value.charge).toEqual(CHARGE);
  });

  it('OQ-40: staff still open no account-credit hold for a member (slice 6)', () => {
    const r = createBooking(input('account_credit', 'staff'));
    expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
  });
});
