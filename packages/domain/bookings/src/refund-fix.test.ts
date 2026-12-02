import { describe, expect, it } from 'vitest';
import {
  bookingRefund,
  cancelBooking,
  previewCancellation,
  rejectBooking,
  rejectUndecidedAtStart,
  type Booking,
  type BookingChargeSnapshot,
  type BookingState,
  type CancellationTier,
} from './index';

/**
 * I6 slice 5 fix pass, domain (BR-BKG-05, OQ-268 / owner ruling R21, OQ-244, OQ-56, BKG-07, AMN-09, OQ-54, OQ-222). A tier refund
 * excludes the round-off line (never above what was paid); a full-basis refund (a property cancellation or closure, a rejection,
 * the OQ-222 rejection at the start, a cancellation while pending approval) returns the whole charge total, the round-off
 * included whether it is positive or negative, recorded as `roundOffMinor` beside the split so the parts still sum to the refund.
 * A held booking refunds 0 whether or not it carries a snapshot (F10: the held check comes first). Synthetic values only.
 */
const HOUR = 3_600_000;
const START = new Date('2026-12-20T04:30:00Z');
const before = (hours: number) => new Date(START.getTime() - hours * HOUR);
const TIERS: CancellationTier[] = [
  { hoursBefore: 48, refundPercent: 100 },
  { hoursBefore: 24, refundPercent: 50 },
  { hoursBefore: 6, refundPercent: 25 },
  { hoursBefore: 0, refundPercent: 0 },
];

const charge = (fee: bigint, tax: bigint, deposit: bigint, roundOff: bigint): BookingChargeSnapshot => ({
  chargeHeadId: '0195f3a0-0000-7000-8000-0000000015c1',
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: '0195f3a0-0000-7000-8000-0000000015e1',
  feeMinor: fee,
  taxMinor: tax,
  depositMinor: deposit,
  roundOffMinor: roundOff,
  totalMinor: fee + tax + deposit + roundOff,
});
/** Fee 1,500.60 + 18% (270.11) + deposit 5,000.00 = 6,770.71, rounded up by 29 paise to 6,771.00. */
const UP = charge(150_060n, 27_011n, 500_000n, 29n);
/** Fee 1,499.95 + 18% (270.05; lines 6,770.00 - 0.35 shown as a negative round-off). */
const DOWN = charge(150_030n, 27_005n, 500_000n, -35n);

const booking = (status: BookingState, c: BookingChargeSnapshot | null, over: Partial<Booking> = {}): Booking => ({
  id: '0195f3a0-0000-7000-8000-000000001501',
  tenantId: '0195f3a0-0000-7000-8000-0000000015aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000015bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000015cc',
  unitId: '0195f3a0-0000-7000-8000-0000000015dd',
  memberId: '0195f3a0-0000-7000-8000-0000000015ee',
  startsAt: START,
  endsAt: new Date(START.getTime() + HOUR),
  blockedUntil: new Date(START.getTime() + HOUR),
  headCount: 1,
  exclusive: true,
  status,
  holdExpiresAt: status === 'held' ? new Date(START.getTime() - 100 * HOUR) : null,
  feeMinor: c?.feeMinor ?? 100_000n,
  taxMinor: c?.taxMinor ?? 0n,
  depositMinor: c?.depositMinor ?? 20_000n,
  refundMinor: 0n,
  currency: 'INR',
  termsHash: 'b'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: TIERS,
  createdByKind: 'consumer',
  decisionReason: null,
  cancelInitiator: null,
  cancelReason: null,
  version: 3,
  paymentOption: c ? 'online' : null,
  charge: c,
  pricedOn: c ? '2026-12-01' : null,
  ...over,
});

const parts = (r: {
  feeMinor: bigint;
  taxMinor: bigint;
  depositMinor: bigint;
  roundOffMinor?: bigint;
  totalMinor: bigint;
}) => [r.feeMinor, r.taxMinor, r.depositMinor, r.roundOffMinor ?? 0n, r.totalMinor];

describe('BR-BKG-05 / OQ-268 (R21) a full-basis refund returns the whole charge total, the round-off included', () => {
  it.each([
    ['a positive round-off', UP, 677_100n],
    ['a negative round-off', DOWN, 677_000n],
  ] as const)('OQ-268: a property cancellation (OQ-54) with %s refunds the whole total paid', (_l, c, total) => {
    const r = bookingRefund(booking('confirmed', c), { action: 'cancel', initiator: 'property', now: before(3) });
    expect(r.basis).toBe('full');
    expect(parts(r)).toEqual([c.feeMinor, c.taxMinor, c.depositMinor, c.roundOffMinor, total]);
    expect(r.totalMinor).toBe(c.totalMinor);
  });

  it('OQ-268 / AMN-09: a closure after the start refunds the whole total with its round-off', () => {
    const r = bookingRefund(booking('confirmed', UP), {
      action: 'cancel',
      initiator: 'property',
      now: new Date(START.getTime() + HOUR / 2),
    });
    expect(parts(r)).toEqual([150_060n, 27_011n, 500_000n, 29n, 677_100n]);
  });

  it('OQ-268 / BKG-07 / OQ-222: a rejection by staff and the system rejection at the start refund the whole total', () => {
    for (const initiator of ['staff', 'system'] as const) {
      const r = bookingRefund(booking('pending_approval', UP), { action: 'reject', initiator, now: START });
      expect(parts(r)).toEqual([150_060n, 27_011n, 500_000n, 29n, 677_100n]);
    }
    const neg = bookingRefund(booking('pending_approval', DOWN), {
      action: 'reject',
      initiator: 'staff',
      now: before(1),
    });
    expect(parts(neg)).toEqual([150_030n, 27_005n, 500_000n, -35n, 677_000n]);
  });

  it('OQ-268 / OQ-270 (R22): cancelling while pending approval refunds the whole total, whoever cancels', () => {
    for (const initiator of ['consumer', 'staff'] as const) {
      const r = bookingRefund(booking('pending_approval', UP), { action: 'cancel', initiator, now: before(1) });
      expect(r.basis).toBe('full');
      expect(parts(r)).toEqual([150_060n, 27_011n, 500_000n, 29n, 677_100n]);
    }
  });

  it('OQ-268: a tier refund excludes the round-off: 100% of a positive round-off charge refunds the lines only', () => {
    const r = bookingRefund(booking('confirmed', UP), { action: 'cancel', initiator: 'consumer', now: before(72) });
    expect(r.basis).toBe('tier');
    expect(parts(r)).toEqual([150_060n, 27_011n, 500_000n, 0n, 677_071n]);
    expect(r.roundOffMinor ?? 0n).toBe(0n);
  });

  it('OQ-268: a 100% tier refund of a negative round-off charge is cut to the total paid (the fee part first)', () => {
    const r = bookingRefund(booking('confirmed', DOWN), { action: 'cancel', initiator: 'consumer', now: before(72) });
    expect(parts(r)).toEqual([149_995n, 27_005n, 500_000n, 0n, 677_000n]);
  });

  it('OQ-268: a partial tier refund (50%) never carries the round-off', () => {
    const r = bookingRefund(booking('confirmed', UP), { action: 'cancel', initiator: 'staff', now: before(30) });
    expect(parts(r)).toEqual([75_030n, 13_506n, 500_000n, 0n, 588_536n]);
  });

  it('OQ-268: a full-basis refund on a charge without a round-off records none (the split stays fee, tax and deposit)', () => {
    const c = charge(150_000n, 27_000n, 500_000n, 0n);
    const r = bookingRefund(booking('confirmed', c), { action: 'cancel', initiator: 'property', now: before(3) });
    expect(parts(r)).toEqual([150_000n, 27_000n, 500_000n, 0n, 677_000n]);
    expect(r.roundOffMinor).toBeUndefined();
  });
});

describe('BR-BKG-05 / OQ-268 the transitions and the preview record the round-off beside the split (it sums to the refund)', () => {
  it('OQ-268 / OQ-54: a property cancellation records the round-off in the split', () => {
    const r = cancelBooking(booking('confirmed', UP), {
      initiator: 'property',
      reason: 'Hall under repair',
      now: before(3),
      expectedVersion: 3,
    });
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(r.value.refundMinor).toBe(677_100n);
    expect(r.value.refundSplit).toEqual({
      feeMinor: 150_060n,
      taxMinor: 27_011n,
      depositMinor: 500_000n,
      roundOffMinor: 29n,
    });
  });

  it('OQ-268 / BKG-07: a staff rejection records a negative round-off in the split', () => {
    const r = rejectBooking(booking('pending_approval', DOWN), 'Hall booked for a society event', before(30), 3);
    expect(r.ok && r.value.refundMinor).toBe(677_000n);
    expect(r.ok && r.value.refundSplit).toEqual({
      feeMinor: 150_030n,
      taxMinor: 27_005n,
      depositMinor: 500_000n,
      roundOffMinor: -35n,
    });
  });

  it('OQ-268 / OQ-222: the system rejection at the start records the whole total', () => {
    const r = rejectUndecidedAtStart(booking('pending_approval', UP), START);
    expect(r.ok && r.value.refundMinor).toBe(677_100n);
    expect(r.ok && r.value.refundSplit?.roundOffMinor).toBe(29n);
  });

  it('OQ-268: a tier cancellation records no round-off', () => {
    const r = cancelBooking(booking('confirmed', UP), {
      initiator: 'consumer',
      reason: null,
      now: before(72),
      expectedVersion: 3,
    });
    expect(r.ok && r.value.refundSplit).toEqual({ feeMinor: 150_060n, taxMinor: 27_011n, depositMinor: 500_000n });
    expect(r.ok && r.value.refundMinor).toBe(677_071n);
  });

  it('OQ-56 / OQ-268: the preview of a property cancellation equals the refund it records (677,100)', () => {
    const p = previewCancellation(booking('confirmed', UP), { initiator: 'property', now: before(3) });
    expect(p.ok && parts(p.value)).toEqual([150_060n, 27_011n, 500_000n, 29n, 677_100n]);
  });
});

describe('OQ-244 (F10) the held check comes before the snapshot', () => {
  it('OQ-244: a held booking refunds 0 even without a charge snapshot (an I3 fee and deposit on it)', () => {
    for (const initiator of ['consumer', 'staff', 'property'] as const) {
      const r = bookingRefund(booking('held', null), { action: 'cancel', initiator, now: before(72) });
      expect(r.basis).toBe('unpaid');
      expect(parts(r)).toEqual([0n, 0n, 0n, 0n, 0n]);
    }
  });

  it('OQ-244: a held paid booking still refunds 0 for a rejection request too', () => {
    const r = bookingRefund(booking('held', UP), { action: 'reject', initiator: 'staff', now: before(72) });
    expect(parts(r)).toEqual([0n, 0n, 0n, 0n, 0n]);
  });
});
