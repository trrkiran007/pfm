import { describe, expect, it } from 'vitest';
import {
  bookingRefund,
  cancelBooking,
  NOT_DECIDED_BEFORE_START,
  previewCancellation,
  rejectBooking,
  rejectUndecidedAtStart,
  type Booking,
  type BookingChargeSnapshot,
  type BookingState,
  type CancellationTier,
} from './index';

/**
 * I6 slice 5 (BR-BKG-05, BKG-07, BKG-08, AMN-08, AMN-09, OQ-54, OQ-56, OQ-209, OQ-210, OQ-212, OQ-222, OQ-244). The refund of a
 * paid booking as a pure function of its snapshot (BR-BKG-08: the stored tiers and charge): the fee at the tier percent rounded
 * half-up, the same percent of its tax rounded half-up separately (OQ-209), the deposit always in full; a property cancellation
 * (OQ-54), a closure (AMN-09), a rejection (BKG-07), a booking never confirmed (OQ-212) and a pending booking undecided at its
 * start (OQ-222) refund 100% of all three; a held booking has received nothing and refunds 0 (OQ-244). The round-off line is
 * never refunded and the refund never exceeds the total paid: any excess (a negative round-off) comes off the fee part first,
 * then the tax part, never the deposit while a fee or tax part remains (slice 5 decision, OQ-268 proposed). Free bookings keep
 * the I3 tiers on a zero charge. Synthetic values only.
 */
const ids = {
  id: '0195f3a0-0000-7000-8000-000000000501',
  tenantId: '0195f3a0-0000-7000-8000-0000000005aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000005bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000005cc',
  unitId: '0195f3a0-0000-7000-8000-0000000005dd',
  memberId: '0195f3a0-0000-7000-8000-0000000005ee',
};
const HOUR = 3_600_000;
const START = new Date('2026-12-20T04:30:00Z');
const before = (hours: number) => new Date(START.getTime() - hours * HOUR);
const TIERS: CancellationTier[] = [
  { hoursBefore: 48, refundPercent: 100 },
  { hoursBefore: 24, refundPercent: 50 },
  { hoursBefore: 6, refundPercent: 25 },
  { hoursBefore: 0, refundPercent: 0 },
];

const charge = (over: Partial<BookingChargeSnapshot> = {}): BookingChargeSnapshot => {
  const c = {
    chargeHeadId: '0195f3a0-0000-7000-8000-0000000005c1',
    taxRateBp: 1800,
    hsnSac: '999652',
    lineDescription: 'Amenity booking',
    roundOffEnabled: true,
    collectingEntityId: '0195f3a0-0000-7000-8000-0000000005e1',
    feeMinor: 150_000n,
    taxMinor: 27_000n,
    depositMinor: 500_000n,
    roundOffMinor: 0n,
    totalMinor: 677_000n,
    ...over,
  };
  return over.totalMinor === undefined
    ? { ...c, totalMinor: c.feeMinor + c.taxMinor + c.depositMinor + c.roundOffMinor }
    : c;
};

const paidBooking = (
  status: BookingState,
  c: BookingChargeSnapshot = charge(),
  over: Partial<Booking> = {},
): Booking => ({
  ...ids,
  startsAt: START,
  endsAt: new Date(START.getTime() + HOUR),
  blockedUntil: new Date(START.getTime() + HOUR),
  headCount: 1,
  exclusive: true,
  status,
  holdExpiresAt: status === 'held' ? new Date(START.getTime() - 100 * HOUR) : null,
  feeMinor: c.feeMinor,
  taxMinor: c.taxMinor,
  depositMinor: c.depositMinor,
  refundMinor: 0n,
  currency: 'INR',
  termsHash: 'a'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: TIERS,
  createdByKind: 'consumer',
  decisionReason: null,
  cancelInitiator: null,
  cancelReason: null,
  version: 3,
  paymentOption: 'online',
  charge: c,
  pricedOn: '2026-12-01',
  ...over,
});

const freeBooking = (status: BookingState, fee = 0n, deposit = 0n): Booking => ({
  ...paidBooking(status),
  feeMinor: fee,
  taxMinor: 0n,
  depositMinor: deposit,
  paymentOption: null,
  charge: null,
  pricedOn: null,
});

const split = (r: { feeMinor: bigint; taxMinor: bigint; depositMinor: bigint; totalMinor: bigint }) => [
  r.feeMinor,
  r.taxMinor,
  r.depositMinor,
  r.totalMinor,
];

describe('BR-BKG-05 refund table of a confirmed paid booking (fee, tax, deposit; consumer and staff by the stored tiers)', () => {
  it.each([
    // hours before start, tier percent, fee part, tax part (27,000 x percent, half-up), deposit in full, total
    [72, 100, 150_000n, 27_000n],
    [48, 100, 150_000n, 27_000n],
    [47.99, 50, 75_000n, 13_500n],
    [24, 50, 75_000n, 13_500n],
    [12, 25, 37_500n, 6_750n],
    [6, 25, 37_500n, 6_750n],
    [5.5, 0, 0n, 0n],
    [0.01, 0, 0n, 0n],
  ] as const)(
    'BR-BKG-05: cancelling %s hours before start refunds the %s per cent tier of the fee and of its tax, the deposit in full',
    (hours, percent, fee, tax) => {
      for (const initiator of ['consumer', 'staff'] as const) {
        const r = bookingRefund(paidBooking('confirmed'), { action: 'cancel', initiator, now: before(hours) });
        expect(r.percent).toBe(percent);
        expect(r.basis).toBe('tier');
        expect(split(r)).toEqual([fee, tax, 500_000n, fee + tax + 500_000n]);
      }
    },
  );

  it('BR-BKG-05 / OQ-54: a property-initiated cancellation refunds 100% of fee, tax and deposit, whatever the notice', () => {
    for (const hours of [72, 12, 1]) {
      const r = bookingRefund(paidBooking('confirmed'), {
        action: 'cancel',
        initiator: 'property',
        now: before(hours),
      });
      expect(r.basis).toBe('full');
      expect(split(r)).toEqual([150_000n, 27_000n, 500_000n, 677_000n]);
    }
  });

  it('AMN-09: a closure (property) cancellation after the start still refunds 100%', () => {
    const r = bookingRefund(paidBooking('confirmed'), { action: 'cancel', initiator: 'property', now: before(-0.5) });
    expect(split(r)).toEqual([150_000n, 27_000n, 500_000n, 677_000n]);
  });

  it('BR-BKG-05: the deposit is refunded in full at the 0% tier; a deposit-only charge refunds its deposit', () => {
    const r = bookingRefund(paidBooking('confirmed'), { action: 'cancel', initiator: 'consumer', now: before(1) });
    expect(split(r)).toEqual([0n, 0n, 500_000n, 500_000n]);
    const depositOnly = charge({ chargeHeadId: null, taxRateBp: 0, feeMinor: 0n, taxMinor: 0n, depositMinor: 80_000n });
    const d = bookingRefund(paidBooking('confirmed', depositOnly), {
      action: 'cancel',
      initiator: 'consumer',
      now: before(1),
    });
    expect(split(d)).toEqual([0n, 0n, 80_000n, 80_000n]);
  });
});

describe('BR-BKG-05 / OQ-209 the tax split and rounding at the half paisa', () => {
  it('BR-BKG-05: fee and tax are each rounded half-up on their own (a half paisa rounds up)', () => {
    // fee 333 at 50% = 166.5 -> 167; tax 59.94 is 60 paise at 18% (rounded at pricing): 50% = 30.
    const c = charge({ feeMinor: 333n, taxMinor: 60n, depositMinor: 0n, roundOffEnabled: false });
    const r = bookingRefund(paidBooking('confirmed', c), { action: 'cancel', initiator: 'consumer', now: before(30) });
    expect(split(r)).toEqual([167n, 30n, 0n, 197n]);
  });

  it('BR-BKG-05: a tax part of an odd paise count at 50% rounds half-up too (27,001 -> 13,501)', () => {
    const c = charge({ feeMinor: 150_005n, taxMinor: 27_001n, depositMinor: 0n, roundOffEnabled: false });
    const r = bookingRefund(paidBooking('confirmed', c), { action: 'cancel', initiator: 'consumer', now: before(30) });
    expect(split(r)).toEqual([75_003n, 13_501n, 0n, 88_504n]);
  });

  it('BR-BKG-05: just under a half paisa rounds down (fee 333 at 25% = 83.25 -> 83; tax 1 at 25% = 0.25 -> 0)', () => {
    const c = charge({ feeMinor: 333n, taxMinor: 1n, depositMinor: 0n, roundOffEnabled: false });
    const r = bookingRefund(paidBooking('confirmed', c), { action: 'cancel', initiator: 'consumer', now: before(10) });
    expect(split(r)).toEqual([83n, 0n, 0n, 83n]);
  });
});

describe('BR-MNY-02 / OQ-268 (proposed) the round-off line is never refunded and the refund never exceeds what was paid', () => {
  it('BR-BKG-05: with a negative round-off a full refund is cut to the total paid (never refunds paise not received)', () => {
    const c = charge({ feeMinor: 100_040n, taxMinor: 18_007n, depositMinor: 0n, roundOffMinor: -47n });
    // lines 118,047 -> total 118,000 (round-off -47): a full refund of the lines would pay back 47 paise never received.
    expect(c.totalMinor).toBe(118_000n);
    const r = bookingRefund(paidBooking('confirmed', c), { action: 'cancel', initiator: 'property', now: before(72) });
    expect(r.totalMinor).toBe(118_000n);
    // The excess comes off the fee part first.
    expect(split(r)).toEqual([99_993n, 18_007n, 0n, 118_000n]);
  });

  it('BR-BKG-05: a positive round-off is not refunded (the refund is the lines only); a negative one caps at the total', () => {
    const c = charge({ feeMinor: 100_020n, taxMinor: 18_004n, depositMinor: 0n, roundOffMinor: -24n });
    const up = charge({ feeMinor: 99_960n, taxMinor: 17_993n, depositMinor: 0n, roundOffMinor: 47n });
    expect(up.totalMinor).toBe(118_000n);
    const r = bookingRefund(paidBooking('confirmed', up), { action: 'cancel', initiator: 'property', now: before(72) });
    expect(split(r)).toEqual([99_960n, 17_993n, 0n, 117_953n]);
    const r2 = bookingRefund(paidBooking('confirmed', c), { action: 'cancel', initiator: 'consumer', now: before(72) });
    expect(r2.totalMinor).toBe(c.totalMinor);
  });

  it('BR-BKG-05: the cap takes the tax part once the fee part is spent, and the deposit last', () => {
    const c = charge({ feeMinor: 10n, taxMinor: 2n, depositMinor: 100_000n, roundOffMinor: -12n });
    expect(c.totalMinor).toBe(100_000n);
    const r = bookingRefund(paidBooking('confirmed', c), { action: 'cancel', initiator: 'property', now: before(72) });
    expect(split(r)).toEqual([0n, 0n, 100_000n, 100_000n]);
    const deep = charge({ feeMinor: 10n, taxMinor: 2n, depositMinor: 100_030n, roundOffMinor: -42n });
    const d = bookingRefund(paidBooking('confirmed', deep), {
      action: 'cancel',
      initiator: 'property',
      now: before(72),
    });
    expect(split(d)).toEqual([0n, 0n, 100_000n, 100_000n]);
  });

  it('BR-BKG-05: a partial refund with a negative round-off is under the total already and is not cut', () => {
    const c = charge({ feeMinor: 100_040n, taxMinor: 18_007n, depositMinor: 0n, roundOffMinor: -47n });
    const r = bookingRefund(paidBooking('confirmed', c), { action: 'cancel', initiator: 'consumer', now: before(30) });
    expect(split(r)).toEqual([50_020n, 9_004n, 0n, 59_024n]);
  });
});

describe('OQ-244 / OQ-212 / BKG-07 / OQ-222 who has paid what', () => {
  it('OQ-244: a held paid booking has received nothing and refunds 0 for every initiator', () => {
    for (const initiator of ['consumer', 'staff', 'property'] as const) {
      const r = bookingRefund(paidBooking('held'), { action: 'cancel', initiator, now: before(72) });
      expect(r.basis).toBe('unpaid');
      expect(split(r)).toEqual([0n, 0n, 0n, 0n]);
    }
  });

  it('OQ-212: cancelling a paid booking still pending approval refunds 100% (never confirmed; its reservation is released whole)', () => {
    for (const hours of [72, 1]) {
      const r = bookingRefund(paidBooking('pending_approval'), {
        action: 'cancel',
        initiator: 'consumer',
        now: before(hours),
      });
      expect(r.basis).toBe('full');
      expect(split(r)).toEqual([150_000n, 27_000n, 500_000n, 677_000n]);
    }
  });

  it('BKG-07: rejecting a paid pending booking refunds 100% (fee, tax and deposit)', () => {
    const r = bookingRefund(paidBooking('pending_approval'), { action: 'reject', initiator: 'staff', now: before(1) });
    expect(split(r)).toEqual([150_000n, 27_000n, 500_000n, 677_000n]);
    const s = bookingRefund(paidBooking('pending_approval'), { action: 'reject', initiator: 'system', now: START });
    expect(split(s)).toEqual([150_000n, 27_000n, 500_000n, 677_000n]);
  });

  it('BR-BKG-05: a free booking refunds 0 by the I3 tiers on its zero charge; an I3 fee without a snapshot keeps its tier refund', () => {
    expect(
      split(bookingRefund(freeBooking('confirmed'), { action: 'cancel', initiator: 'consumer', now: before(1) })),
    ).toEqual([0n, 0n, 0n, 0n]);
    const i3 = bookingRefund(freeBooking('confirmed', 100_000n, 20_000n), {
      action: 'cancel',
      initiator: 'consumer',
      now: before(30),
    });
    expect(split(i3)).toEqual([50_000n, 0n, 20_000n, 70_000n]);
    const i3Rejected = bookingRefund(freeBooking('pending_approval', 100_000n), {
      action: 'reject',
      initiator: 'staff',
      now: before(30),
    });
    expect(split(i3Rejected)).toEqual([0n, 0n, 0n, 0n]);
  });
});

describe('BKG-08 / BKG-07 the transitions record the split on the booking', () => {
  it('BKG-08: cancelling a confirmed paid booking records the refund total and its split', () => {
    const r = cancelBooking(paidBooking('confirmed'), {
      initiator: 'consumer',
      reason: null,
      now: before(30),
      expectedVersion: 3,
    });
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(r.value.refundMinor).toBe(588_500n);
    expect(r.value.refundSplit).toEqual({ feeMinor: 75_000n, taxMinor: 13_500n, depositMinor: 500_000n });
  });

  it('OQ-244: cancelling a held paid booking records a zero split', () => {
    const r = cancelBooking(paidBooking('held'), {
      initiator: 'staff',
      reason: 'Asked',
      now: before(30),
      expectedVersion: 3,
    });
    expect(r.ok && r.value.refundSplit).toEqual({ feeMinor: 0n, taxMinor: 0n, depositMinor: 0n });
  });

  it('BKG-08: a free booking records no split (the I3 refund field only)', () => {
    const r = cancelBooking(freeBooking('confirmed'), {
      initiator: 'consumer',
      reason: null,
      now: before(30),
      expectedVersion: 3,
    });
    expect(r.ok && r.value.refundSplit).toBeNull();
    expect(r.ok && r.value.refundMinor).toBe(0n);
  });

  it('BKG-07: rejecting a paid pending booking records the full refund', () => {
    const r = rejectBooking(paidBooking('pending_approval'), 'Hall booked for a society event', before(30), 3);
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(r.value.status).toBe('rejected');
    expect(r.value.refundMinor).toBe(677_000n);
    expect(r.value.refundSplit).toEqual({ feeMinor: 150_000n, taxMinor: 27_000n, depositMinor: 500_000n });
    expect(r.value.cancelInitiator).toBeNull();
  });

  it('BKG-07: rejecting a free pending booking keeps the I3 result (no refund, no split)', () => {
    const r = rejectBooking(freeBooking('pending_approval'), 'Not available', before(30), 3);
    expect(r.ok && r.value.refundMinor).toBe(0n);
    expect(r.ok && r.value.refundSplit).toBeNull();
  });
});

describe('OQ-222 a paid booking still pending approval at its start', () => {
  it('OQ-222: at or after the start the system rejects it with reason code not_decided_before_start and a full refund', () => {
    for (const now of [START, new Date(START.getTime() + 5 * HOUR)]) {
      const r = rejectUndecidedAtStart(paidBooking('pending_approval'), now);
      expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
      if (!r.ok) continue;
      expect(r.value.status).toBe('rejected');
      expect(r.value.decisionReason).toBe(NOT_DECIDED_BEFORE_START);
      expect(NOT_DECIDED_BEFORE_START).toBe('not_decided_before_start');
      expect(r.value.cancelInitiator).toBeNull();
      expect(r.value.refundMinor).toBe(677_000n);
      expect(r.value.refundSplit).toEqual({ feeMinor: 150_000n, taxMinor: 27_000n, depositMinor: 500_000n });
      expect(r.value.version).toBe(4);
    }
  });

  it('OQ-222: before the start it is INVALID_STATE (staff may still decide)', () => {
    const r = rejectUndecidedAtStart(paidBooking('pending_approval'), new Date(START.getTime() - 1));
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('OQ-222: a free pending booking keeps the I3 behaviour (not rejected by the system)', () => {
    const r = rejectUndecidedAtStart(freeBooking('pending_approval'), START);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it.each(['held', 'confirmed', 'cancelled', 'rejected', 'expired'] as const)(
    'OQ-222: a paid booking that is %s is not rejected by the sweep (INVALID_STATE)',
    (status) => {
      const r = rejectUndecidedAtStart(paidBooking(status), START);
      expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    },
  );
});

describe('OQ-56 the cancellation preview is the refund the cancellation would record', () => {
  it.each([
    ['consumer', 72],
    ['consumer', 30],
    ['consumer', 10],
    ['consumer', 1],
    ['staff', 30],
    ['property', 1],
  ] as const)('OQ-56: the %s preview %s hours ahead equals the cancellation', (initiator, hours) => {
    const now = before(hours);
    const p = previewCancellation(paidBooking('confirmed'), { initiator, now });
    const c = cancelBooking(paidBooking('confirmed'), {
      initiator,
      reason: 'Synthetic reason',
      now,
      expectedVersion: 3,
    });
    expect(p.ok && c.ok).toBe(true);
    if (!p.ok || !c.ok) return;
    expect(p.value.totalMinor).toBe(c.value.refundMinor);
    expect({ feeMinor: p.value.feeMinor, taxMinor: p.value.taxMinor, depositMinor: p.value.depositMinor }).toEqual(
      c.value.refundSplit,
    );
  });

  it('OQ-56: a booking that cannot be cancelled has no preview (INVALID_STATE): closed states, and after the start unless the property cancels', () => {
    for (const status of ['cancelled', 'rejected', 'expired', 'completed', 'no_show', 'checked_in'] as const) {
      const p = previewCancellation(paidBooking(status), { initiator: 'consumer', now: before(30) });
      expect(!p.ok && p.error.code).toBe('INVALID_STATE');
    }
    const started = previewCancellation(paidBooking('confirmed'), { initiator: 'staff', now: START });
    expect(!started.ok && started.error.code).toBe('INVALID_STATE');
    const property = previewCancellation(paidBooking('confirmed'), { initiator: 'property', now: START });
    expect(property.ok).toBe(true);
  });
});
