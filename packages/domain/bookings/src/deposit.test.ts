import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEPOSIT_DECISION_ALERT_DAYS,
  depositDecisionOverdue,
  validateDepositDecisionAlertDays,
  BOOKING_STATES,
  BookingErrorCodes,
  DEPOSIT_RELEASABLE_STATUSES,
  DEPOSIT_RELEASE_REASON_MAX,
  cancelBooking,
  decideDepositRelease,
  depositReleaseReason,
  heldDepositOf,
  markNoShow,
  previewCancellation,
  releaseDepositInFull,
  type Booking,
  type BookingChargeSnapshot,
  type BookingState,
} from './index';

/**
 * I6 slice 8 (BKG-12, BR-BKG-09, BKG-11, OQ-220, OQ-221). The deposit release decision as a pure function of the booking and the
 * injected clock: allowed only once the booking has ended (now at or after its end), only for a booking that took the money and
 * was not given it back (confirmed past its end, checked in, completed or no-show), never for a held, pending, expired, cancelled
 * or rejected one (a cancellation or rejection already refunded the deposit in full, BR-BKG-05; a held or expired booking never
 * paid it). 0 <= released <= held; a deduction (released < held) needs a reason of 1 to 300 trimmed code points; forfeiture is a
 * release of 0 with a reason; once only. A no-show keeps its fee and its tax (BR-BKG-09) and its deposit follows the same rule
 * (OQ-221). Synthetic values only.
 */
const ids = {
  id: '0195f3a0-0000-7000-8000-000000000801',
  tenantId: '0195f3a0-0000-7000-8000-0000000008aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000008bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000008cc',
  unitId: '0195f3a0-0000-7000-8000-0000000008dd',
  memberId: '0195f3a0-0000-7000-8000-0000000008ee',
};
const HOUR = 3_600_000;
const START = new Date('2026-12-20T04:30:00Z');
const END = new Date(START.getTime() + HOUR);
const AFTER_END = new Date(END.getTime() + 1);

const charge = (over: Partial<BookingChargeSnapshot> = {}): BookingChargeSnapshot => {
  const c = {
    chargeHeadId: '0195f3a0-0000-7000-8000-0000000008c1',
    taxRateBp: 1800,
    hsnSac: '999652',
    lineDescription: 'Amenity booking',
    roundOffEnabled: true,
    collectingEntityId: '0195f3a0-0000-7000-8000-0000000008e1',
    feeMinor: 150_000n,
    taxMinor: 27_000n,
    depositMinor: 500_000n,
    roundOffMinor: 0n,
    ...over,
  };
  return { ...c, totalMinor: c.feeMinor + c.taxMinor + c.depositMinor + c.roundOffMinor };
};

const booking = (
  status: BookingState,
  c: BookingChargeSnapshot | null = charge(),
  over: Partial<Booking> = {},
): Booking => ({
  ...ids,
  startsAt: START,
  endsAt: END,
  blockedUntil: END,
  headCount: 1,
  exclusive: true,
  status,
  holdExpiresAt: status === 'held' ? new Date(START.getTime() - 100 * HOUR) : null,
  feeMinor: c?.feeMinor ?? 0n,
  taxMinor: c?.taxMinor ?? 0n,
  depositMinor: c?.depositMinor ?? 0n,
  refundMinor: 0n,
  currency: 'INR',
  termsHash: 'a'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
  createdByKind: 'consumer',
  decisionReason: null,
  cancelInitiator: null,
  cancelReason: null,
  version: 4,
  paymentOption: c ? 'online' : null,
  charge: c,
  pricedOn: c ? '2026-12-01' : null,
  ...over,
});

const release = (b: Booking, releasedMinor: bigint, reason: string | null = null, now: Date = AFTER_END) =>
  decideDepositRelease(b, { releasedMinor, reason, now, decidedBy: 'staff', decided: false });

const reasonOf = (r: ReturnType<typeof release>) =>
  r.ok ? null : (r.error.details?.[0] as { reason?: string; field?: string; code?: string } | undefined);

describe('BKG-12 / OQ-220 which bookings may have their deposit released, and when', () => {
  it('BKG-12: the releasable statuses are exactly confirmed (past its end), checked in, completed and no-show', () => {
    expect([...DEPOSIT_RELEASABLE_STATUSES].sort()).toEqual(['checked_in', 'completed', 'confirmed', 'no_show']);
  });

  const table = BOOKING_STATES.flatMap((status) => [
    [status, 'before the end', new Date(END.getTime() - 1)] as const,
    [status, 'at the end', END] as const,
    [status, 'after the end', AFTER_END] as const,
  ]);

  it.each(table)('BKG-12: a %s booking %s', (status, _when, now) => {
    const r = release(booking(status), 500_000n, null, now);
    const releasable = (DEPOSIT_RELEASABLE_STATUSES as readonly string[]).includes(status);
    if (!releasable) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(BookingErrorCodes.INVALID_STATE);
      expect(reasonOf(r)).toEqual({ entity: 'Booking', reason: 'deposit_not_releasable', status });
      return;
    }
    if (now.getTime() < END.getTime()) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(BookingErrorCodes.INVALID_STATE);
      expect(reasonOf(r)).toEqual({ entity: 'Booking', reason: 'booking_not_ended' });
      return;
    }
    expect(r).toEqual({
      ok: true,
      value: {
        state: 'released',
        heldMinor: 500_000n,
        releasedMinor: 500_000n,
        deductedMinor: 0n,
        reason: null,
        decidedBy: 'staff',
        decidedAt: now,
      },
    });
  });

  it('BKG-12 / BR-BKG-05: cancelled and rejected bookings were refunded the deposit in full with their refund; held and expired ones never paid it', () => {
    for (const status of ['cancelled', 'rejected', 'held', 'expired', 'pending_approval'] as const)
      expect(reasonOf(release(booking(status), 0n, 'kept'))).toMatchObject({ reason: 'deposit_not_releasable' });
  });

  it('BKG-12: a booking without a deposit (free, or a fee with no deposit) has nothing to release', () => {
    expect(reasonOf(release(booking('completed', null), 0n))).toEqual({ entity: 'Booking', reason: 'no_deposit' });
    expect(reasonOf(release(booking('completed', charge({ depositMinor: 0n })), 0n))).toEqual({
      entity: 'Booking',
      reason: 'no_deposit',
    });
    expect(heldDepositOf(booking('completed', null))).toBe(0n);
    expect(heldDepositOf(booking('completed'))).toBe(500_000n);
  });

  it('BKG-12: a deposit is decided once only (a second decision is INVALID_STATE deposit_decided)', () => {
    const r = decideDepositRelease(booking('completed'), {
      releasedMinor: 500_000n,
      reason: null,
      now: AFTER_END,
      decidedBy: 'staff',
      decided: true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe(BookingErrorCodes.INVALID_STATE);
    expect(reasonOf(r)).toEqual({ entity: 'Booking', reason: 'deposit_decided' });
  });
});

describe('BKG-12 / OQ-220 the amount and the reason', () => {
  it.each([
    // [released, reason, state, deducted, stored reason]
    [500_000n, null, 'released', 0n, null],
    [500_000n, 'given anyway', 'released', 0n, null],
    [499_999n, 'Scuffed floor', 'partially_released', 1n, 'Scuffed floor'],
    [1n, '  Broken chair  ', 'partially_released', 499_999n, 'Broken chair'],
    [0n, 'Hall left damaged', 'forfeited', 500_000n, 'Hall left damaged'],
  ] as const)(
    'BKG-12: releasing %s of 500000 with reason %j is %s (deducted %s)',
    (released, reason, state, deducted, stored) => {
      const r = release(booking('completed'), released, reason);
      expect(r).toEqual({
        ok: true,
        value: {
          state,
          heldMinor: 500_000n,
          releasedMinor: released,
          deductedMinor: deducted,
          reason: stored,
          decidedBy: 'staff',
          decidedAt: AFTER_END,
        },
      });
    },
  );

  it.each([
    [499_999n, null],
    [0n, null],
    [250_000n, '   '],
    [0n, ''],
  ] as const)(
    'BKG-12: a deduction (release %s) without a reason (%j) is 400 VALIDATION_FAILED on reason',
    (released, reason) => {
      const r = release(booking('completed'), released, reason);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe(BookingErrorCodes.VALIDATION_FAILED);
      expect(reasonOf(r)).toMatchObject({ field: 'reason' });
    },
  );

  it('BKG-12: releasing more than the deposit held is 422 DEPOSIT_RELEASE_EXCEEDS_HELD; a negative amount is 400 on releasedMinor', () => {
    const over = release(booking('completed'), 500_001n);
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.error.code).toBe(BookingErrorCodes.DEPOSIT_RELEASE_EXCEEDS_HELD);
      expect(over.error.details).toEqual([{ field: 'releasedMinor', code: 'exceeds_held', heldMinor: '500000' }]);
    }
    const negative = release(booking('completed'), -1n, 'x');
    expect(negative.ok).toBe(false);
    if (!negative.ok) expect(negative.error.code).toBe(BookingErrorCodes.VALIDATION_FAILED);
    expect(reasonOf(negative)).toMatchObject({ field: 'releasedMinor' });
  });

  it('BKG-12: the reason is 1 to 300 trimmed code points (300 emoji pass, 301 are refused)', () => {
    expect(DEPOSIT_RELEASE_REASON_MAX).toBe(300);
    expect(depositReleaseReason('  ok  ')).toEqual({ ok: true, value: 'ok' });
    const emoji = '\u{1F600}'.repeat(300);
    expect(depositReleaseReason(` ${emoji} `)).toEqual({ ok: true, value: emoji });
    expect(depositReleaseReason('\u{1F600}'.repeat(301)).ok).toBe(false);
    expect(depositReleaseReason('x'.repeat(301)).ok).toBe(false);
    expect(depositReleaseReason('   ').ok).toBe(false);
    const long = release(booking('completed'), 0n, 'y'.repeat(301));
    expect(reasonOf(long)).toMatchObject({ field: 'reason' });
  });

  it('BKG-12: the order of checks: no deposit, then decided once, then the status, then the end, then the amount and the reason', () => {
    // A decided deposit of a booking not yet ended: decided wins.
    const decided = decideDepositRelease(booking('confirmed'), {
      releasedMinor: 9_999_999n,
      reason: null,
      now: START,
      decidedBy: 'staff',
      decided: true,
    });
    expect(reasonOf(decided)).toMatchObject({ reason: 'deposit_decided' });
    // A cancelled booking with an over-release: the status wins.
    expect(reasonOf(release(booking('cancelled'), 9_999_999n))).toMatchObject({ reason: 'deposit_not_releasable' });
    // Before the end with an over-release: the end wins.
    expect(reasonOf(release(booking('confirmed'), 9_999_999n, null, START))).toMatchObject({
      reason: 'booking_not_ended',
    });
  });
});

describe('OQ-220 the automatic release with the flag off', () => {
  it('OQ-220: the system releases the whole deposit after the end, with no reason, decided by the system', () => {
    expect(releaseDepositInFull(booking('confirmed'), AFTER_END, false)).toEqual({
      ok: true,
      value: {
        state: 'released',
        heldMinor: 500_000n,
        releasedMinor: 500_000n,
        deductedMinor: 0n,
        reason: null,
        decidedBy: 'system',
        decidedAt: AFTER_END,
      },
    });
    expect(releaseDepositInFull(booking('confirmed'), new Date(END.getTime() - 1), false).ok).toBe(false);
    expect(releaseDepositInFull(booking('no_show'), AFTER_END, true).ok).toBe(false);
    expect(releaseDepositInFull(booking('cancelled'), AFTER_END, false).ok).toBe(false);
  });
});

describe('BR-BKG-09 / OQ-221 a no-show keeps the fee; the deposit follows BKG-12', () => {
  it('BR-BKG-09: a paid no-show records no refund and cannot be cancelled or previewed afterwards (the fee and its tax are kept)', () => {
    const confirmed = booking('confirmed');
    const moved = markNoShow(confirmed, new Date(START.getTime() + 31 * 60_000), 30, confirmed.version);
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.value).toMatchObject({ status: 'no_show', refundMinor: 0n });
    expect(moved.value.refundSplit ?? null).toBeNull();
    expect(previewCancellation(moved.value, { initiator: 'staff', now: AFTER_END }).ok).toBe(false);
    expect(
      cancelBooking(moved.value, {
        initiator: 'property',
        reason: 'late',
        now: AFTER_END,
        expectedVersion: moved.value.version,
      }).ok,
    ).toBe(false);
  });

  it('BR-BKG-09 / OQ-221: after a no-show the deposit is released, partly kept or forfeited as for any ended booking', () => {
    const noShow = booking('no_show');
    expect(release(noShow, 500_000n)).toMatchObject({ ok: true, value: { state: 'released' } });
    expect(release(noShow, 100_000n, 'Cleaning')).toMatchObject({ ok: true, value: { state: 'partially_released' } });
    expect(release(noShow, 0n, 'No-show')).toMatchObject({ ok: true, value: { state: 'forfeited' } });
    // A no-show before the end (marked after the grace) still waits for the end.
    expect(reasonOf(release(noShow, 500_000n, null, new Date(END.getTime() - 1)))).toMatchObject({
      reason: 'booking_not_ended',
    });
  });
});

describe('OQ-300 (owner ruling R35) a deposit undecided too long after the end, with bkg.deposit_release on', () => {
  const ENDED = new Date('2026-12-01T09:30:00Z');
  const DAY = 86_400_000;
  const at = (days: number, extraMs = 0) => new Date(ENDED.getTime() + days * DAY + extraMs);

  it('OQ-300: the stored default is 30 days after the end; a value is a whole number of days from 1 to 365', () => {
    expect(DEFAULT_DEPOSIT_DECISION_ALERT_DAYS).toBe(30);
    for (const ok of [1, 30, 365]) expect(validateDepositDecisionAlertDays(ok)).toEqual({ ok: true, value: ok });
    for (const bad of [0, 366, 1.5, -1, Number.NaN])
      expect(validateDepositDecisionAlertDays(bad)).toMatchObject({ ok: false, error: { code: 'VALIDATION_FAILED' } });
  });

  it.each([
    [29, false],
    [30, false],
    [31, true],
  ])(
    'OQ-300: with N = 30, %i days after the end the deposit is overdue for a decision: %s (longer than N days)',
    (days, overdue) => {
      expect(depositDecisionOverdue(ENDED, at(days), 30)).toBe(overdue);
    },
  );

  it('OQ-300: just past N days counts; exactly N days does not; N comes from the property (5 days here)', () => {
    expect(depositDecisionOverdue(ENDED, at(5), 5)).toBe(false);
    expect(depositDecisionOverdue(ENDED, at(5, 1), 5)).toBe(true);
    expect(depositDecisionOverdue(ENDED, at(4), 5)).toBe(false);
  });
});
