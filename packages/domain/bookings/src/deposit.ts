import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { Booking } from './booking';
import type { BookingState } from './booking-state';
import { BookingErrorCodes, invalidField } from './errors';

/**
 * I6 slice 8 (BKG-12, OQ-220, migration 0108): the states of a booking's deposit. `held` is the deposit of a booking that took it
 * and has not been decided (no row; derived from the booking); a decision is `released` (in full), `partially_released` (part
 * kept, with a reason) or `forfeited` (released 0, with a reason). A decision never changes.
 */
export const DEPOSIT_STATES = ['held', 'released', 'partially_released', 'forfeited'] as const;
export type DepositState = (typeof DEPOSIT_STATES)[number];
export type DepositDecisionState = Exclude<DepositState, 'held'>;

/** OQ-220: who decided: staff through the route (flag on), or the system's sweep after the end (flag off). */
export type DepositDecidedBy = 'staff' | 'system';

/**
 * BKG-12: the statuses whose deposit can be released once the booking has ended: a booking that took the money and was not given
 * it back. Against the section 12 machine: `confirmed` (attendance not tracked, or not marked), `checked_in`, `completed`,
 * `no_show` (BR-BKG-09, OQ-221). Never `held` or `expired` (nothing paid), `pending_approval` (not yet confirmed), `cancelled` or
 * `rejected` (the deposit was refunded in full with the refund, BR-BKG-05).
 */
export const DEPOSIT_RELEASABLE_STATUSES = ['confirmed', 'checked_in', 'completed', 'no_show'] as const;
const RELEASABLE: ReadonlySet<BookingState> = new Set(DEPOSIT_RELEASABLE_STATUSES);

/** BKG-12: the most code points a deduction reason may have (the 0108 column check counts characters). */
export const DEPOSIT_RELEASE_REASON_MAX = 300;

/** A deposit decision as the domain makes it: integer paise (BR-MNY-01), held = released + deducted. */
export interface DepositDecision {
  readonly state: DepositDecisionState;
  readonly heldMinor: bigint;
  readonly releasedMinor: bigint;
  readonly deductedMinor: bigint;
  /** The deduction reason (trimmed); null when the deposit is released in full. Shown to staff only, never in events or audit. */
  readonly reason: string | null;
  readonly decidedBy: DepositDecidedBy;
  /** The injected clock at the decision. */
  readonly decidedAt: Date;
}

export interface DepositReleaseInput {
  readonly releasedMinor: bigint;
  /** Required (1 to 300 trimmed code points) for any deduction; ignored when the deposit is released in full. */
  readonly reason: string | null;
  /** The injected clock (never the real date). */
  readonly now: Date;
  readonly decidedBy: DepositDecidedBy;
  /** Whether the booking's deposit was already decided (a decision is made once). */
  readonly decided: boolean;
}

/** BKG-12: the deposit the booking holds: its charge snapshot's deposit line; 0 for a free booking or one before I6. */
export function heldDepositOf(b: Booking): bigint {
  return b.charge?.depositMinor ?? 0n;
}

const invalidState = (reason: string, extra: Record<string, unknown> = {}): DomainError =>
  domainError(BookingErrorCodes.INVALID_STATE, 'The deposit of this booking cannot be released now', [
    { entity: 'Booking', reason, ...extra },
  ]);

/** BKG-12: the deduction reason, trimmed, 1 to 300 code points (as PostgreSQL's char_length counts); otherwise 400 on `reason`. */
export function depositReleaseReason(raw: string): Result<string, DomainError> {
  const reason = raw.trim();
  const length = [...reason].length;
  if (length < 1 || length > DEPOSIT_RELEASE_REASON_MAX)
    return invalidField('reason', `must be 1 to ${DEPOSIT_RELEASE_REASON_MAX} characters`);
  return ok(reason);
}

/**
 * BKG-12 / OQ-220 / OQ-221: the deposit decision for `b` at `now`, a pure function of the booking and the injected clock. Checks in
 * order: the booking has a deposit (else INVALID_STATE `no_deposit`); it was not decided (`deposit_decided`); its status is
 * releasable (`deposit_not_releasable`); it has ended, `now` at or after its end (`booking_not_ended`); then the amount (a negative
 * one is 400 on `releasedMinor`, more than held is 422 DEPOSIT_RELEASE_EXCEEDS_HELD) and the reason (any deduction needs one, 400
 * on `reason`). A full release keeps no reason; a release of 0 is a forfeiture.
 */
export function decideDepositRelease(b: Booking, input: DepositReleaseInput): Result<DepositDecision, DomainError> {
  const held = heldDepositOf(b);
  if (held <= 0n) return err(invalidState('no_deposit'));
  if (input.decided) return err(invalidState('deposit_decided'));
  if (!RELEASABLE.has(b.status)) return err(invalidState('deposit_not_releasable', { status: b.status }));
  if (input.now.getTime() < b.endsAt.getTime()) return err(invalidState('booking_not_ended'));
  const released = input.releasedMinor;
  if (released < 0n) return invalidField('releasedMinor', 'must not be negative');
  if (released > held)
    return err(
      domainError(BookingErrorCodes.DEPOSIT_RELEASE_EXCEEDS_HELD, 'The release is more than the deposit held', [
        { field: 'releasedMinor', code: 'exceeds_held', heldMinor: held.toString() },
      ]),
    );
  const deducted = held - released;
  let reason: string | null = null;
  if (deducted > 0n) {
    const r = depositReleaseReason(input.reason ?? '');
    if (!r.ok) return err(r.error);
    reason = r.value;
  }
  const state: DepositDecisionState =
    deducted === 0n ? 'released' : released === 0n ? 'forfeited' : 'partially_released';
  return ok({
    state,
    heldMinor: held,
    releasedMinor: released,
    deductedMinor: deducted,
    reason,
    decidedBy: input.decidedBy,
    decidedAt: input.now,
  });
}

/** OQ-220: with `bkg.deposit_release` off, the system releases the whole deposit once the booking has ended (no reason). */
export function releaseDepositInFull(b: Booking, now: Date, decided: boolean): Result<DepositDecision, DomainError> {
  return decideDepositRelease(b, { releasedMinor: heldDepositOf(b), reason: null, now, decidedBy: 'system', decided });
}

/**
 * OQ-300 (owner ruling R35, I6 slice 8 fix F2): with `bkg.deposit_release` on, staff decide every deposit; a deposit still undecided
 * longer than N days after its booking's end is alerted (never released by the system while the flag is on). N is a stored
 * per-property booking setting (CLAUDE.md 1.12) with this default.
 */
export const DEFAULT_DEPOSIT_DECISION_ALERT_DAYS = 30;
/** OQ-300: the stored N is a whole number of days from 1 to 365 (the database checks the same range). */
export const DEPOSIT_DECISION_ALERT_DAYS_MIN = 1;
export const DEPOSIT_DECISION_ALERT_DAYS_MAX = 365;

export function validateDepositDecisionAlertDays(days: number): Result<number, DomainError> {
  if (!Number.isInteger(days) || days < DEPOSIT_DECISION_ALERT_DAYS_MIN || days > DEPOSIT_DECISION_ALERT_DAYS_MAX)
    return invalidField('depositDecisionAlertDays', 'must be a whole number of days from 1 to 365');
  return ok(days);
}

/**
 * OQ-300: a deposit is overdue for a decision once more than `days` whole days (of 24 hours, on the injected clock) have passed
 * since its booking's end: exactly N days after the end is not yet overdue.
 */
export function depositDecisionOverdue(endsAt: Date, now: Date, days: number): boolean {
  return now.getTime() - endsAt.getTime() > days * 86_400_000;
}
