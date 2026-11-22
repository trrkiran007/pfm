import { describe, expect, it } from 'vitest';
import { createBooking, type Booking, type NewBookingInput } from './booking';
import { DEFAULT_CANCELLATION_TIERS, type CancellationTier } from './policy';
import {
  approveBooking,
  cancelBooking,
  checkInBooking,
  completeBooking,
  computeRefund,
  markNoShow,
  rejectBooking,
  hoursBeforeStart,
} from './lifecycle';
import type { BookingState } from './booking-state';

const HOUR = 3_600_000;
const START = new Date('2026-11-23T04:30:00Z'); // 10:00 IST
const END = new Date('2026-11-23T05:30:00Z'); // 11:00 IST
const ids = {
  id: '0195f3a0-0000-7000-8000-000000000001',
  tenantId: '0195f3a0-0000-7000-8000-0000000000aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000000bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000000cc',
  unitId: '0195f3a0-0000-7000-8000-0000000000dd',
  memberId: '0195f3a0-0000-7000-8000-0000000000ee',
};
const TIERS: CancellationTier[] = [
  { hoursBefore: 24, refundPercent: 100 },
  { hoursBefore: 6, refundPercent: 50 },
  { hoursBefore: 0, refundPercent: 0 },
];
const SNAPSHOT = { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' } as const;

const base = (over: Partial<NewBookingInput> = {}): NewBookingInput => ({
  ...ids,
  startsAt: START,
  endsAt: END,
  blockedUntil: END,
  headCount: 1,
  exclusive: true,
  approvalMode: 'auto_confirm',
  feeMinor: 0n,
  taxMinor: 0n,
  depositMinor: 0n,
  currency: 'INR',
  termsHash: 'a'.repeat(64),
  canonicalTerms: '{"v":1}',
  amenitySnapshot: { ...SNAPSHOT },
  cancellationTiers: TIERS,
  createdByKind: 'consumer',
  ...over,
});

/** A booking in the given state, built through the creation rule so the snapshot fields are real. */
function bookingIn(state: BookingState, over: Partial<NewBookingInput> = {}): Booking {
  // A charge is refused at creation until I6 (OQ-40), so the money of a fixture is set after the free booking is built.
  const { feeMinor = 0n, depositMinor = 0n, ...rest } = over;
  const created = createBooking(
    base({ approvalMode: state === 'pending_approval' ? 'staff_approval' : 'auto_confirm', ...rest }),
  );
  if (!created.ok) throw new Error(created.error.code);
  // Other states are reached by the transitions under test (BR-BKG-08 snapshot fields come from creation).
  return { ...created.value, status: state, feeMinor, depositMinor };
}

const at = (ms: number) => new Date(ms);
const BEFORE_BY = (hours: number) => new Date(START.getTime() - hours * HOUR);

describe('BR-BKG-05 refund tiers (pure function, integer paise)', () => {
  const fee = 100_000n;
  it.each([
    [24, 100n],
    [23.99, 50n],
    [6, 50n],
    [5.99, 0n],
    [0, 0n],
  ])('BR-BKG-05: cancelling %s hours before start refunds the tier percentage', (hours, pct) => {
    expect(
      computeRefund({ feeMinor: fee, depositMinor: 0n, tiers: TIERS, hoursBefore: hours, initiator: 'consumer' }),
    ).toBe((fee * pct) / 100n);
  });

  it('BR-BKG-05: the deposit is refunded in full whatever the tier', () => {
    expect(
      computeRefund({ feeMinor: fee, depositMinor: 50_000n, tiers: TIERS, hoursBefore: 0, initiator: 'consumer' }),
    ).toBe(50_000n);
  });

  it('BR-BKG-05: a property cancellation refunds 100% of fee and deposit regardless of notice', () => {
    expect(
      computeRefund({ feeMinor: fee, depositMinor: 50_000n, tiers: TIERS, hoursBefore: -2, initiator: 'property' }),
    ).toBe(150_000n);
  });

  it('BR-BKG-05: a percentage refund rounds half-up to the paise', () => {
    expect(
      computeRefund({ feeMinor: 333n, depositMinor: 0n, tiers: TIERS, hoursBefore: 10, initiator: 'consumer' }),
    ).toBe(167n);
  });

  it('BR-BKG-05: a free booking with no deposit refunds nothing', () => {
    expect(
      computeRefund({
        feeMinor: 0n,
        depositMinor: 0n,
        tiers: DEFAULT_CANCELLATION_TIERS,
        hoursBefore: 48,
        initiator: 'staff',
      }),
    ).toBe(0n);
  });

  it('BR-BKG-05: hours before start are measured from the instant of cancellation', () => {
    expect(hoursBeforeStart(START, BEFORE_BY(24))).toBe(24);
    expect(hoursBeforeStart(START, at(START.getTime() + HOUR))).toBe(-1);
  });
});

describe('BKG-07 approve and reject (booking:update)', () => {
  it('BKG-07: approving a pending booking confirms it and bumps the version', () => {
    const r = approveBooking(bookingIn('pending_approval'), BEFORE_BY(48), 1);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.status).toBe('confirmed');
      expect(r.value.version).toBe(2);
    }
  });

  it('BKG-07: approving a confirmed booking is INVALID_STATE', () => {
    const r = approveBooking(bookingIn('confirmed'), BEFORE_BY(48), 1);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('BKG-07: approving a booking whose start has passed is INVALID_STATE', () => {
    const r = approveBooking(bookingIn('pending_approval'), at(START.getTime() + 1), 1);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('BKG-07: approving with a stale version is VERSION_CONFLICT (409)', () => {
    const r = approveBooking(bookingIn('pending_approval'), BEFORE_BY(48), 7);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
  });

  it('BKG-07: rejecting a pending booking needs a reason; a blank reason is VALIDATION_FAILED', () => {
    const r = rejectBooking(bookingIn('pending_approval'), '   ', BEFORE_BY(48), 1);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });

  it('BKG-07: rejecting with a reason moves a pending booking to rejected and records the reason', () => {
    const r = rejectBooking(bookingIn('pending_approval'), 'Hall needed for repairs', BEFORE_BY(48), 1);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.status).toBe('rejected');
      expect(r.value.decisionReason).toBe('Hall needed for repairs');
      expect(r.value.version).toBe(2);
    }
  });

  it('BKG-07: rejecting a confirmed booking is INVALID_STATE', () => {
    const r = rejectBooking(bookingIn('confirmed'), 'reason', BEFORE_BY(48), 1);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('BKG-07: rejecting with a stale version is VERSION_CONFLICT', () => {
    const r = rejectBooking(bookingIn('pending_approval'), 'reason', BEFORE_BY(48), 3);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
  });
});

describe('BKG-08 cancellation with refund (booking:delete; OQ-10 transitions)', () => {
  const fee = 100_000n;
  const paid = (state: BookingState) => bookingIn(state, { feeMinor: fee, depositMinor: 0n });

  it('BKG-08 / OQ-10: a held booking may be cancelled', () => {
    const r = cancelBooking(bookingIn('held'), {
      initiator: 'consumer',
      reason: null,
      now: BEFORE_BY(48),
      expectedVersion: 1,
    });
    expect(r.ok && r.value.status).toBe('cancelled');
  });

  it('BKG-08 / OQ-10: a pending approval booking may be cancelled', () => {
    const r = cancelBooking(bookingIn('pending_approval'), {
      initiator: 'staff',
      reason: 'Member asked',
      now: BEFORE_BY(48),
      expectedVersion: 1,
    });
    expect(r.ok && r.value.status).toBe('cancelled');
  });

  it('BKG-08: a confirmed booking may be cancelled and the refund and reason are recorded on it', () => {
    const r = cancelBooking(paid('confirmed'), {
      initiator: 'consumer',
      reason: 'Plans changed',
      now: BEFORE_BY(30),
      expectedVersion: 1,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.status).toBe('cancelled');
      expect(r.value.refundMinor).toBe(fee);
      expect(r.value.cancelInitiator).toBe('consumer');
      expect(r.value.cancelReason).toBe('Plans changed');
      expect(r.value.version).toBe(2);
    }
  });

  it('BR-BKG-05: a cancellation 12 hours ahead refunds 50% under the snapshot tiers', () => {
    const r = cancelBooking(paid('confirmed'), {
      initiator: 'consumer',
      reason: null,
      now: BEFORE_BY(12),
      expectedVersion: 1,
    });
    expect(r.ok && r.value.refundMinor).toBe(50_000n);
  });

  it('BR-BKG-08: the refund uses the tiers stored on the booking at creation, not any later policy', () => {
    const snapshotOnly = bookingIn('confirmed', {
      feeMinor: fee,
      depositMinor: 0n,
      cancellationTiers: [{ hoursBefore: 0, refundPercent: 100 }],
    });
    const r = cancelBooking(snapshotOnly, {
      initiator: 'consumer',
      reason: null,
      now: BEFORE_BY(2),
      expectedVersion: 1,
    });
    expect(r.ok && r.value.refundMinor).toBe(fee);
  });

  it('BKG-08: a consumer or staff cancellation after the start is INVALID_STATE', () => {
    const r = cancelBooking(paid('confirmed'), {
      initiator: 'consumer',
      reason: null,
      now: at(START.getTime()),
      expectedVersion: 1,
    });
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('AMN-09: a property (closure) cancellation refunds in full even inside the notice period', () => {
    const r = cancelBooking(paid('confirmed'), {
      initiator: 'property',
      reason: 'maintenance',
      now: BEFORE_BY(1),
      expectedVersion: 1,
    });
    expect(r.ok && r.value.refundMinor).toBe(fee);
  });

  it('BKG-08: a staff cancellation needs a reason', () => {
    const r = cancelBooking(paid('confirmed'), {
      initiator: 'staff',
      reason: null,
      now: BEFORE_BY(48),
      expectedVersion: 1,
    });
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });

  it('BKG-08: a stale version is VERSION_CONFLICT', () => {
    const r = cancelBooking(paid('confirmed'), {
      initiator: 'consumer',
      reason: null,
      now: BEFORE_BY(48),
      expectedVersion: 2,
    });
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
  });

  it.each(['checked_in', 'completed', 'no_show', 'cancelled', 'rejected', 'expired'] as const)(
    'section 12: a %s booking cannot be cancelled (INVALID_STATE)',
    (state) => {
      const r = cancelBooking(paid(state), { initiator: 'staff', reason: 'x', now: BEFORE_BY(48), expectedVersion: 1 });
      expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    },
  );
});

describe('BKG-11 attendance (check-in, complete, no-show; flag bkg.attendance)', () => {
  it('BKG-11: a confirmed booking is checked in before it ends', () => {
    const r = checkInBooking(bookingIn('confirmed'), at(START.getTime() + 5 * 60_000), 1);
    expect(r.ok && r.value.status).toBe('checked_in');
  });

  it('BKG-11: check-in after the booking has ended is INVALID_STATE', () => {
    const r = checkInBooking(bookingIn('confirmed'), END, 1);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('BKG-11: a pending approval booking cannot be checked in', () => {
    const r = checkInBooking(bookingIn('pending_approval'), at(START.getTime()), 1);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('BKG-11: a checked-in booking completes', () => {
    const r = completeBooking({ ...bookingIn('checked_in') }, END, 1);
    expect(r.ok && r.value.status).toBe('completed');
  });

  it('BKG-11: a confirmed booking cannot complete without check-in', () => {
    const r = completeBooking(bookingIn('confirmed'), END, 1);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('BKG-11: a no-show is recorded only after the grace period (default 30 minutes)', () => {
    const early = markNoShow(bookingIn('confirmed'), at(START.getTime() + 29 * 60_000), 30, 1);
    expect(!early.ok && early.error.code).toBe('INVALID_STATE');
    const late = markNoShow(bookingIn('confirmed'), at(START.getTime() + 30 * 60_000), 30, 1);
    expect(late.ok && late.value.status).toBe('no_show');
  });

  it('BKG-11: a checked-in booking cannot be marked no-show', () => {
    const r = markNoShow(bookingIn('checked_in'), at(START.getTime() + 60 * 60_000), 30, 1);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });

  it('BKG-11: attendance actions with a stale version are VERSION_CONFLICT', () => {
    const r = checkInBooking(bookingIn('confirmed'), at(START.getTime()), 4);
    expect(!r.ok && r.error.code).toBe('VERSION_CONFLICT');
  });
});

describe('section 12 lifecycle actions: every action from every state (legal or INVALID_STATE)', () => {
  const now = at(START.getTime() - 48 * HOUR);
  const ALL: BookingState[] = [
    'held',
    'pending_approval',
    'confirmed',
    'checked_in',
    'completed',
    'no_show',
    'cancelled',
    'rejected',
    'expired',
  ];
  const legal: Record<'approve' | 'reject' | 'cancel' | 'checkIn' | 'complete' | 'noShow', BookingState[]> = {
    approve: ['pending_approval'],
    reject: ['pending_approval'],
    cancel: ['held', 'pending_approval', 'confirmed'],
    checkIn: ['confirmed'],
    complete: ['checked_in'],
    noShow: ['confirmed'],
  };
  const run = (action: keyof typeof legal, state: BookingState) => {
    const b = bookingIn(state === 'pending_approval' ? 'pending_approval' : state);
    const b2 = { ...b, status: state };
    switch (action) {
      case 'approve':
        return approveBooking(b2, now, 1);
      case 'reject':
        return rejectBooking(b2, 'reason', now, 1);
      case 'cancel':
        return cancelBooking(b2, { initiator: 'staff', reason: 'x', now, expectedVersion: 1 });
      case 'checkIn':
        return checkInBooking(b2, START, 1);
      case 'complete':
        return completeBooking(b2, END, 1);
      case 'noShow':
        return markNoShow(b2, at(START.getTime() + 60 * 60_000), 30, 1);
    }
  };
  for (const action of Object.keys(legal) as Array<keyof typeof legal>) {
    for (const state of ALL) {
      const isLegal = legal[action].includes(state);
      it(`section 12: ${action} from ${state} is ${isLegal ? 'legal' : 'INVALID_STATE'}`, () => {
        const r = run(action, state);
        expect(r.ok).toBe(isLegal);
        if (!isLegal && !r.ok) expect(r.error.code).toBe('INVALID_STATE');
      });
    }
  }
});
