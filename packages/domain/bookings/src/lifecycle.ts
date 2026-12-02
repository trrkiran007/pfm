import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { type Booking, type CancelInitiator } from './booking';
import { transitionBooking, type BookingState } from './booking-state';
import { BookingErrorCodes } from './errors';
import { refundPercentFor, type CancellationTier } from './policy';
import { bookingRefund, type BookingRefund } from './refund';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
export const MAX_REASON_LENGTH = 300;
/** BKG-11: the no-show grace period when the property has not set one (configurable per property). */
export const DEFAULT_GRACE_MINUTES = 30;

/** Hours from `now` to the start; negative once the booking has started. */
export function hoursBeforeStart(startsAt: Date, now: Date): number {
  return (startsAt.getTime() - now.getTime()) / HOUR_MS;
}

/**
 * BR-BKG-05: the refund. A property cancellation returns the fee and the deposit in full. Otherwise the fee is
 * refunded at the tier percentage reached by the notice (rounded half-up to the paise) and the deposit always in
 * full. Integer paise throughout (BR-MNY-01).
 */
export function computeRefund(input: {
  readonly feeMinor: bigint;
  readonly depositMinor: bigint;
  readonly tiers: readonly CancellationTier[];
  readonly hoursBefore: number;
  readonly initiator: CancelInitiator;
}): bigint {
  if (input.initiator === 'property') return input.feeMinor + input.depositMinor;
  const percent = BigInt(refundPercentFor(input.tiers, input.hoursBefore));
  const feeRefund = (input.feeMinor * percent + 50n) / 100n;
  return feeRefund + input.depositMinor;
}

const versionConflict = (): DomainError =>
  domainError('VERSION_CONFLICT', 'The record was changed by someone else; reload and retry');

/** Optimistic concurrency (CLAUDE.md section 8): the caller's version must be the stored one. */
function checkVersion(b: Booking, expectedVersion: number): Result<true, DomainError> {
  return b.version === expectedVersion ? ok(true as const) : err(versionConflict());
}

/** Version, then the section 12 machine; the moved booking has its version bumped. */
function move(b: Booking, to: BookingState, expectedVersion: number): Result<Booking, DomainError> {
  const v = checkVersion(b, expectedVersion);
  if (!v.ok) return err(v.error);
  const t = transitionBooking(b.status, to, 'staff');
  if (!t.ok) return err(t.error);
  return ok({ ...b, status: to, version: b.version + 1 });
}

const reasonIssue = (reason: string | null, required: boolean): DomainError | null => {
  const trimmed = reason?.trim() ?? '';
  if (trimmed.length === 0) {
    return required
      ? domainError(BookingErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'reason', message: 'is required' },
        ])
      : null;
  }
  if (trimmed.length > MAX_REASON_LENGTH) {
    return domainError(BookingErrorCodes.VALIDATION_FAILED, 'Validation failed', [
      { field: 'reason', message: `must be at most ${MAX_REASON_LENGTH} characters` },
    ]);
  }
  return null;
};

/** BKG-07: a pending booking is approved (confirmed) before its start. Approval after the start is INVALID_STATE. */
export function approveBooking(b: Booking, now: Date, expectedVersion: number): Result<Booking, DomainError> {
  const v = checkVersion(b, expectedVersion);
  if (!v.ok) return err(v.error);
  if (b.status !== 'pending_approval') {
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'Only a pending approval booking can be approved', [
        { entity: 'Booking', from: b.status },
      ]),
    );
  }
  if (now.getTime() >= b.startsAt.getTime()) {
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'The booking has already started and cannot be approved', [
        { entity: 'Booking' },
      ]),
    );
  }
  return move(b, 'confirmed', expectedVersion);
}

/**
 * BKG-07: a pending booking is rejected with a reason (required). The reason is kept on the booking. I6 slice 5 (BKG-07): a paid
 * pending booking records a full refund and its split (fee, tax and deposit); a free one keeps the I3 result (no refund).
 */
export function rejectBooking(
  b: Booking,
  reason: string,
  now: Date,
  expectedVersion: number,
): Result<Booking, DomainError> {
  const issue = reasonIssue(reason, true);
  if (issue) return err(issue);
  const moved = move(b, 'rejected', expectedVersion);
  if (!moved.ok) return moved;
  return ok({
    ...moved.value,
    decisionReason: reason.trim(),
    ...refundFields(b, bookingRefund(b, rejection('staff', now))),
  });
}

/** OQ-222: the decision reason code of a paid booking the system rejected at its start (no initiator, OQ-224). */
export const NOT_DECIDED_BEFORE_START = 'not_decided_before_start';

/**
 * OQ-222 / BKG-07: a paid booking still pending approval at its start (`now`, the injected clock, at or after the start) is
 * rejected by the system with the reason code `not_decided_before_start` and a full refund (fee, tax and deposit). A free pending
 * booking keeps the I3 behaviour and any other status is not the sweep's: INVALID_STATE. The version is bumped.
 */
export function rejectUndecidedAtStart(b: Booking, now: Date): Result<Booking, DomainError> {
  if (!b.charge || b.status !== 'pending_approval' || now.getTime() < b.startsAt.getTime()) {
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'Only a paid booking pending approval at its start is rejected', [
        { entity: 'Booking', from: b.status },
      ]),
    );
  }
  const t = transitionBooking(b.status, 'rejected', 'system');
  if (!t.ok) return err(t.error);
  return ok({
    ...b,
    status: 'rejected',
    version: b.version + 1,
    decisionReason: NOT_DECIDED_BEFORE_START,
    cancelInitiator: null,
    ...refundFields(b, bookingRefund(b, rejection('system', now))),
  });
}

const rejection = (initiator: 'staff' | 'system', now: Date) => ({ action: 'reject' as const, initiator, now });

/** The refund recorded on the booking: the total always, the split only for a paid booking (BR-BKG-05, OQ-209). */
const refundFields = (b: Booking, r: BookingRefund): Pick<Booking, 'refundMinor' | 'refundSplit'> => ({
  refundMinor: r.totalMinor,
  refundSplit: b.charge
    ? {
        feeMinor: r.feeMinor,
        taxMinor: r.taxMinor,
        depositMinor: r.depositMinor,
        ...(r.roundOffMinor !== undefined ? { roundOffMinor: r.roundOffMinor } : {}),
      }
    : null,
});

export interface CancelInput {
  readonly initiator: CancelInitiator;
  /** Staff and property cancellations need a reason; a consumer may leave it empty. */
  readonly reason: string | null;
  readonly now: Date;
  readonly expectedVersion: number;
}

/** The statuses a cancellation may leave (section 12 with OQ-10). */
const CANCELLABLE: ReadonlySet<Booking['status']> = new Set(['held', 'pending_approval', 'confirmed']);

/**
 * BKG-08 / OQ-48: whether `initiator` may cancel `b` at `now`: a cancellable status (held, pending approval, confirmed), and before
 * the start unless the property cancels (a closure may cancel at any time).
 */
function cancellable(b: Booking, initiator: CancelInitiator, now: Date): Result<true, DomainError> {
  if (!CANCELLABLE.has(b.status)) {
    const t = transitionBooking(b.status, 'cancelled', 'staff');
    if (!t.ok) return err(t.error);
  }
  if (initiator !== 'property' && now.getTime() >= b.startsAt.getTime()) {
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'The booking has already started and cannot be cancelled', [
        { entity: 'Booking' },
      ]),
    );
  }
  return ok(true as const);
}

/**
 * OQ-56 / BR-BKG-05: the refund a cancellation by `initiator` at `now` would record, without cancelling: the same pure function
 * the cancellation uses, so the preview equals the refund recorded at that instant. A booking that could not be cancelled then
 * has no preview (INVALID_STATE).
 */
export function previewCancellation(
  b: Booking,
  input: { readonly initiator: CancelInitiator; readonly now: Date },
): Result<BookingRefund, DomainError> {
  const c = cancellable(b, input.initiator, input.now);
  if (!c.ok) return err(c.error);
  return ok(bookingRefund(b, { action: 'cancel', initiator: input.initiator, now: input.now }));
}

/**
 * BKG-08 / BR-BKG-05 / AMN-09: cancel a held, pending or confirmed booking (section 12 and OQ-10). The refund is computed from the
 * snapshot stored on the booking (`bookingRefund`) and recorded with its split for a paid booking; a held booking (no money
 * received) refunds 0. A consumer or staff cancellation after the start is INVALID_STATE; a property (closure) cancellation is
 * allowed at any time.
 */
export function cancelBooking(b: Booking, input: CancelInput): Result<Booking, DomainError> {
  const required = input.initiator !== 'consumer';
  const issue = reasonIssue(input.reason, required);
  if (issue) return err(issue);
  const v = checkVersion(b, input.expectedVersion);
  if (!v.ok) return err(v.error);
  const allowed = cancellable(b, input.initiator, input.now);
  if (!allowed.ok) return allowed;
  const moved = move(b, 'cancelled', input.expectedVersion);
  if (!moved.ok) return moved;
  const refund = bookingRefund(b, { action: 'cancel', initiator: input.initiator, now: input.now });
  return ok({
    ...moved.value,
    ...refundFields(b, refund),
    cancelInitiator: input.initiator,
    cancelReason: input.reason?.trim() ? input.reason.trim() : null,
  });
}

/** BKG-11: check-in of a confirmed booking, before it ends. */
export function checkInBooking(b: Booking, now: Date, expectedVersion: number): Result<Booking, DomainError> {
  const v = checkVersion(b, expectedVersion);
  if (!v.ok) return err(v.error);
  if (now.getTime() >= b.endsAt.getTime()) {
    return err(domainError(BookingErrorCodes.INVALID_STATE, 'The booking has already ended', [{ entity: 'Booking' }]));
  }
  return move(b, 'checked_in', expectedVersion);
}

/** BKG-11: a checked-in booking completes. */
export function completeBooking(b: Booking, _now: Date, expectedVersion: number): Result<Booking, DomainError> {
  return move(b, 'completed', expectedVersion);
}

/** BKG-11: a confirmed booking that did not check in is a no-show, only once the grace period has passed. */
export function markNoShow(
  b: Booking,
  now: Date,
  graceMinutes: number,
  expectedVersion: number,
): Result<Booking, DomainError> {
  const v = checkVersion(b, expectedVersion);
  if (!v.ok) return err(v.error);
  if (now.getTime() < b.startsAt.getTime() + graceMinutes * MINUTE_MS) {
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'The no-show grace period has not passed yet', [{ graceMinutes }]),
    );
  }
  return move(b, 'no_show', expectedVersion);
}
