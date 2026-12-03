import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { isBlockingBooking, type ActiveBooking } from './availability';
import { holdSecondsLeft, type Booking } from './booking';
import { transitionBooking, type BookingState } from './booking-state';
import { BookingErrorCodes } from './errors';

/**
 * I6 slice 4 (BR-BKG-03, OQ-216): the stable outcome codes of a booking payment that confirmed nothing, the codes of
 * `bookings.booking.payment-unplaced.v1`. The money stays account credit.
 */
export const UNPLACED_OUTCOMES = [
  'booking_not_found',
  'booking_closed',
  'slot_taken',
  'capacity_full',
  'start_passed',
  'amount_mismatch',
  'capture_review',
  'already_paid',
  'not_final',
] as const;
export type UnplacedOutcome = (typeof UNPLACED_OUTCOMES)[number];

/** What arrived for a booking: a verified online payment (OQ-128 realisation, OQ-142 review flag) or reserved credit. */
export interface ArrivingPayment {
  readonly amountMinor: bigint;
  readonly realisation: 'final' | 'subject_to_realisation';
  readonly captureReview: boolean;
}

/** I6 slice 6 (BKG-06): the four ways a paid booking's money (or charge) arrives; the booking's option must match. */
export type ArrivalSource = 'online' | 'account_credit' | 'offline' | 'add_to_invoice';

/**
 * Fix F1 (OQ-213) and I6 slice 6 (OQ-215): the sources that confirm only a live hold. Reserved credit and an add-to-invoice
 * charge move no new money, so a lapsed or expired hold is refused (the caller answers 409 HOLD_EXPIRED); a payment (online or
 * offline, BKG-06) that arrives late confirms only when the slot is still free (BR-BKG-03, OQ-09).
 */
const LIVE_HOLD_ONLY: ReadonlySet<ArrivalSource> = new Set<ArrivalSource>(['account_credit', 'add_to_invoice']);

/** The slot of a late payment as re-checked under the amenity lock (BR-BKG-01, BR-BKG-02). */
export type LateSlot = 'free' | 'slot_taken' | 'capacity_full';

export type ArrivalDecision =
  | {
      readonly kind: 'confirm';
      /** The booking moved (confirmed, or pending approval on a staff-approval amenity), version bumped. */
      readonly booking: Booking;
      /** True when the hold had lapsed at `now` (BR-BKG-03); false for a live hold. */
      readonly late: boolean;
    }
  | { readonly kind: 'unplaced'; readonly outcome: UnplacedOutcome }
  /**
   * Fix F1 (OQ-213): reserved account credit arrived for a hold that is no longer live. Credit never confirms late (only a
   * payment does, OQ-09); the caller answers 409 HOLD_EXPIRED and releases the reservation. Never announced as unplaced.
   */
  | { readonly kind: 'refused'; readonly reason: 'hold_expired' };

export interface ArrivalInput {
  /** The booking read under the amenity lock and its own row lock; null when the tenant has no such booking. */
  readonly booking: Booking | null;
  readonly payment: ArrivingPayment;
  /** True when another payment (or credit) was already decided `confirmed` or `pending_approval` for this booking. */
  readonly alreadyPaid: boolean;
  /** The late slot re-check (`lateSlotCheck`); ignored for a live hold, which holds its slot. */
  readonly slot: LateSlot;
  /** The transaction's injected clock (never the database clock). */
  readonly now: Date;
  /**
   * How the money arrived: an online payment for an `online` booking, reserved credit for an `account_credit` one, a staff
   * offline payment for an `offline` one, or the add-to-invoice charge Receivables accepted for an `add_to_invoice` one (I6
   * slice 6, BKG-06; no money moved, the amount is the snapshot total).
   */
  readonly source: ArrivalSource;
}

const PAID_STATES: ReadonlySet<BookingState> = new Set([
  'confirmed',
  'pending_approval',
  'checked_in',
  'completed',
  'no_show',
]);

const unplaced = (outcome: UnplacedOutcome): ArrivalDecision => ({ kind: 'unplaced', outcome });

/**
 * BR-BKG-03 / OQ-216 / OQ-09 / ADR-0006 step 4: what a booking payment does to its booking. Pure; the caller holds the amenity
 * lock and the booking row lock and passes the slot re-check. Precedence: no booking; a non-final realisation (never confirms,
 * OQ-128); a capture flagged for review (OQ-142); a booking already paid; a closed booking (cancelled, rejected) or money of
 * another kind than the booking's option; an amount other than the snapshot total; a start already passed (the injected clock);
 * then a live hold confirms (or waits for staff approval), and a lapsed or expired hold confirms late only when its slot is
 * free: to confirmed, or to pending approval on a staff-approval amenity (OQ-256, owner ruling R18: the payment-event edge
 * expired -> pending_approval). Account credit (fix F1) confirms only a live hold: a lapsed or expired one is `refused`
 * `hold_expired`, after the earlier checks.
 */
export function decidePaymentArrival(input: ArrivalInput): ArrivalDecision {
  const b = input.booking;
  if (b === null) return unplaced('booking_not_found');
  if (input.payment.realisation !== 'final') return unplaced('not_final');
  if (input.payment.captureReview) return unplaced('capture_review');
  if (input.alreadyPaid || PAID_STATES.has(b.status)) return unplaced('already_paid');
  if (b.status !== 'held' && b.status !== 'expired') return unplaced('booking_closed');
  if (!b.charge || b.paymentOption !== input.source) return unplaced('booking_closed');
  if (input.payment.amountMinor !== b.charge.totalMinor) return unplaced('amount_mismatch');
  if (input.now.getTime() >= b.startsAt.getTime()) return unplaced('start_passed');
  const approval = b.amenitySnapshot.approvalMode === 'staff_approval';
  const live = b.status === 'held' && b.holdExpiresAt !== null && b.holdExpiresAt.getTime() > input.now.getTime();
  if (!live) {
    if (LIVE_HOLD_ONLY.has(input.source)) return { kind: 'refused', reason: 'hold_expired' };
    if (input.slot !== 'free') return unplaced(input.slot);
  }
  const to: BookingState = approval ? 'pending_approval' : 'confirmed';
  const moved = transitionBooking(b.status, to, 'payment_event');
  if (!moved.ok) return unplaced('booking_closed');
  return { kind: 'confirm', booking: { ...b, status: to, version: b.version + 1 }, late: !live };
}

const overlaps = (aStart: Date, aEnd: Date, bStart: Date, bEnd: Date) =>
  aStart.getTime() < bEnd.getTime() && bStart.getTime() < aEnd.getTime();

/**
 * BR-BKG-01 / BR-BKG-02 / OQ-09: the slot of a late payment, re-checked under the amenity lock against the other bookings of the
 * amenity that block time at `now` (a lapsed hold frees its slot, BKG-04): an exclusive slot is taken by any of them over the
 * booking's blocked range; a shared slot is full when their head counts plus this booking's exceed the capacity. A closed
 * amenity or a blackout over the slot (AMN-09) is taken. The booking itself never counts.
 */
export function lateSlotCheck(
  booking: Booking,
  others: readonly ActiveBooking[],
  amenity: { readonly capacity: number; readonly open: boolean },
  now: Date,
): LateSlot {
  if (!amenity.open) return 'slot_taken';
  const live = others.filter(
    (o) =>
      o.id !== booking.id &&
      isBlockingBooking(o, now) &&
      overlaps(booking.startsAt, booking.blockedUntil, o.startsAt, o.blockedUntil),
  );
  if (booking.exclusive) return live.length > 0 ? 'slot_taken' : 'free';
  const used = live.reduce((sum, o) => sum + o.headCount, 0);
  return used + booking.headCount > amenity.capacity ? 'capacity_full' : 'free';
}

export type ReversalDecision =
  | { readonly kind: 'cancel'; readonly booking: Booking }
  | { readonly kind: 'flag'; readonly booking: Booking }
  | { readonly kind: 'none' };

const FLAGGED_STATES: ReadonlySet<BookingState> = new Set(['confirmed', 'checked_in', 'completed', 'no_show']);

/**
 * OQ-217 / OQ-224 / ADR-0006 step 6: what the reversal of a booking payment does to the booking. Only the payment that decided the
 * booking (`confirmed` or `pending_approval`) touches it: a held or pending booking is cancelled by the system (no initiator,
 * refund 0, no reason text); a confirmed booking (or one past it) stays as it is and is flagged `payment_reversed_at` once.
 * Forward-only: nothing else changes.
 */
export function decidePaymentReversal(
  b: Booking,
  decided: 'confirmed' | 'pending_approval' | 'unplaced' | null,
  now: Date,
): ReversalDecision {
  if (decided !== 'confirmed' && decided !== 'pending_approval') return { kind: 'none' };
  if (b.status === 'held' || b.status === 'pending_approval') {
    const t = transitionBooking(b.status, 'cancelled', 'system');
    if (!t.ok) return { kind: 'none' };
    return {
      kind: 'cancel',
      booking: {
        ...b,
        status: 'cancelled',
        refundMinor: 0n,
        cancelInitiator: null,
        cancelReason: null,
        version: b.version + 1,
      },
    };
  }
  if (FLAGGED_STATES.has(b.status)) {
    if (b.paymentReversedAt) return { kind: 'none' };
    return { kind: 'flag', booking: { ...b, paymentReversedAt: now, version: b.version + 1 } };
  }
  return { kind: 'none' };
}

/** OQ-213: what paying a held booking from account credit needs: the snapshot total and entity, and the hold expiry. */
export interface CreditPayableHold {
  readonly totalMinor: bigint;
  readonly collectingEntityId: string;
  readonly holdExpiresAt: Date;
}

/**
 * OQ-213 / BKG-04: a booking may be paid from account credit only while it is a live `account_credit` hold at `now` (the
 * injected clock; under a whole second left counts as lapsed, as for the online order): a lapsed or expired hold is
 * HOLD_EXPIRED (409); an online booking or any other state is INVALID_STATE (409).
 */
export function creditPayableHold(b: Booking, now: Date): Result<CreditPayableHold, DomainError> {
  if (b.paymentOption !== 'account_credit' || !b.charge)
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'This booking is not paid from account credit', [
        { entity: 'Booking' },
      ]),
    );
  const left = b.holdExpiresAt ? holdSecondsLeft(b.holdExpiresAt, now) : 0;
  if (b.status === 'expired' || (b.status === 'held' && left < 1))
    return err(domainError(BookingErrorCodes.HOLD_EXPIRED, 'The hold on this slot has expired; quote again'));
  if (b.status !== 'held' || !b.holdExpiresAt)
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'This booking has nothing to pay', [
        { entity: 'Booking', status: b.status },
      ]),
    );
  return ok({
    totalMinor: b.charge.totalMinor,
    collectingEntityId: b.charge.collectingEntityId,
    holdExpiresAt: b.holdExpiresAt,
  });
}

/** OQ-283 / R28: the stable system reason of a hold released because Receivables refused its settlement. */
export const REFUSED_HOLD_REASON = 'settlement_refused';

/**
 * OQ-283 / R28 (I6 slice 6 fix F1): a staff booking whose offline payment or add-to-invoice charge Receivables refused after the
 * hold was placed (the entity changed, billing disabled, a payment that now needs approval, the booking closed, any refusal)
 * releases the hold at once, so the slot and the booking limits are never stranded: `held` moves to `cancelled` by the system
 * (no initiator, refund 0: nothing was taken). Null when the booking already left `held` (nothing to release).
 */
export function releaseRefusedHold(b: Booking): Booking | null {
  if (b.status !== 'held') return null;
  const t = transitionBooking(b.status, 'cancelled', 'system');
  if (!t.ok) return null;
  return {
    ...b,
    status: 'cancelled',
    refundMinor: 0n,
    cancelInitiator: null,
    cancelReason: null,
    version: b.version + 1,
  };
}
