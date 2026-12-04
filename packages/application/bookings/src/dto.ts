import type { Booking, DepositReleaseMode, PaymentDecision } from '@propsquare/domain-bookings';

/**
 * The booking as the API returns it, and as an idempotent replay stores it (ADR-0007). Plain JSON: instants are ISO
 * strings and money is integer paise as a decimal string (BR-MNY-01), so the stored response replays unchanged.
 */
export interface BookingDto {
  readonly id: string;
  readonly propertyId: string;
  readonly amenityId: string;
  readonly unitId: string | null;
  readonly memberId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly headCount: number;
  readonly exclusive: boolean;
  readonly status: Booking['status'];
  readonly feeMinor: string;
  readonly taxMinor: string;
  readonly depositMinor: string;
  readonly refundMinor: string;
  readonly currency: string;
  readonly termsHash: string;
  readonly createdByKind: Booking['createdByKind'];
  readonly decisionReason: string | null;
  readonly cancelInitiator: Booking['cancelInitiator'];
  readonly cancelReason: string | null;
  readonly version: number;
  /**
   * I6 slice 3 (BKG-04, OQ-229, OQ-235): when a hold lapses (null when not held), how a paid booking is paid, its round-off and
   * total, and its charge snapshot with the day it was priced on (null for a free booking). Optional because a response stored
   * for an idempotent replay before I6 slice 3 has none; the API answers null (round-off 0, total fee + tax + deposit) then.
   */
  readonly holdExpiresAt?: string | null;
  readonly paymentOption?: NonNullable<Booking['paymentOption']> | null;
  readonly roundOffMinor?: string;
  readonly totalMinor?: string;
  readonly charge?: BookingChargeDto | null;
  /**
   * I6 slice 5 (BR-BKG-05, OQ-209): the refund a cancellation or rejection of a paid booking recorded, split into fee, tax and
   * deposit (their sum is `refundMinor`); null for a free booking and before any refund. Optional for responses stored before.
   */
  readonly refundSplit?: RefundSplitDto | null;
  /**
   * I6 slice 6 (BKG-06, API-08): the Receivables ids of a paid booking where known: its staff offline payment and that payment's
   * receipt, and its booking invoice once posted (ids only, never document numbers, ADR-0008). Absent for a free booking and on
   * responses that were not read with them.
   */
  /**
   * I6 slice 6 fix F11 (OQ-125): on a staff offline booking creation only, the other payments of the property whose non-cash mode
   * and reference match (a warning; ids only).
   */
  readonly duplicateReference?: { readonly paymentIds: readonly string[] };
  /**
   * I6 slice 7 (BR-BKG-06, OQ-219): the reason staff gave to override the defaulter block; on staff answers of a booking created
   * with an override only (never on a consumer's read or `/me`).
   */
  readonly defaulterOverrideReason?: string;
  /**
   * I6 slice 8 (BKG-12): the deposit of a booking that took one: held, or the decision (released, partially released, forfeited),
   * refunded with a cancellation or rejection, or not taken (a hold that never confirmed). The deduction reason is on staff answers
   * only (never on a consumer's read or `/me`). Absent for a booking without a deposit and on responses stored before.
   */
  readonly deposit?: BookingDepositDto | null;
  readonly paymentRefs?: {
    readonly offlinePaymentId: string | null;
    readonly receiptId: string | null;
    readonly invoiceId: string | null;
  };
  /**
   * I6 slice 10 fix (R37 / OQ-308, BR-BKG-03): on the single reads of a paid booking, what became of the money that arrived for
   * it: none yet (pending), placed, or unplaced (kept as account credit). No amounts. Absent otherwise.
   */
  readonly paymentDecision?: PaymentDecision;
}

/** BKG-12: a booking's deposit as the API shows it (integer paise as decimal strings). */
export interface BookingDepositDto {
  readonly state: 'held' | 'released' | 'partially_released' | 'forfeited' | 'refunded' | 'not_taken';
  readonly heldMinor: string;
  readonly releasedMinor: string | null;
  readonly deductedMinor: string | null;
  readonly decidedBy: 'staff' | 'system' | null;
  readonly decidedAt: string | null;
  /** Staff answers only: the deduction reason (null when none). */
  readonly reason?: string | null;
  /** I6 slice 10 fix (R38 / OQ-309): the staff single read only: staff decide (manual) or the system releases (automatic). */
  readonly mode?: DepositReleaseMode;
}

/** BR-BKG-05: the parts of a refund, integer paise as decimal strings. */
export interface RefundSplitDto {
  readonly feeMinor: string;
  readonly taxMinor: string;
  readonly depositMinor: string;
  /** OQ-268 (R21): the signed round-off a full-basis refund returns; "0" otherwise. Optional for responses stored before. */
  readonly roundOffMinor?: string;
}

/**
 * OQ-56 (I6 slice 5): what cancelling the booking now would refund, from the same pure function the cancellation uses at the
 * injected clock (`asOf`): who would cancel, the basis and percent, and the fee, tax and deposit parts with their total.
 */
export interface CancellationPreviewDto {
  readonly bookingId: string;
  readonly initiator: 'consumer' | 'staff' | 'property';
  readonly basis: 'unpaid' | 'tier' | 'full';
  readonly percent: number;
  readonly feeMinor: string;
  readonly taxMinor: string;
  readonly depositMinor: string;
  /** OQ-268 (R21): the signed round-off a full-basis refund returns; "0" for a tier refund. */
  readonly roundOffMinor: string;
  readonly totalMinor: string;
  readonly currency: string;
  readonly asOf: string;
}

/** OQ-229: the charge snapshot of a paid booking as the API shows it (ids, rate, codes and the round-off setting). */
export interface BookingChargeDto {
  readonly chargeHeadId: string | null;
  readonly taxRateBp: number;
  readonly hsnSac: string | null;
  readonly lineDescription: string | null;
  readonly collectingEntityId: string;
  readonly roundOffEnabled: boolean;
  readonly pricedOn: string | null;
}

export function toBookingDto(b: Booking, view: { readonly staff?: boolean } = {}): BookingDto {
  return {
    id: b.id,
    propertyId: b.propertyId,
    amenityId: b.amenityId,
    unitId: b.unitId,
    memberId: b.memberId,
    startsAt: b.startsAt.toISOString(),
    endsAt: b.endsAt.toISOString(),
    headCount: b.headCount,
    exclusive: b.exclusive,
    status: b.status,
    feeMinor: b.feeMinor.toString(),
    taxMinor: b.taxMinor.toString(),
    depositMinor: b.depositMinor.toString(),
    refundMinor: b.refundMinor.toString(),
    currency: b.currency,
    termsHash: b.termsHash,
    createdByKind: b.createdByKind,
    decisionReason: b.decisionReason,
    cancelInitiator: b.cancelInitiator,
    cancelReason: b.cancelReason,
    version: b.version,
    // Fix F8: the expiry of a hold only while it is held (the row keeps it after expiry, confirmation or cancellation).
    holdExpiresAt: b.status === 'held' && b.holdExpiresAt ? b.holdExpiresAt.toISOString() : null,
    paymentOption: b.paymentOption ?? null,
    roundOffMinor: (b.charge?.roundOffMinor ?? 0n).toString(),
    totalMinor: (b.charge?.totalMinor ?? b.feeMinor + b.taxMinor + b.depositMinor).toString(),
    charge: b.charge
      ? {
          chargeHeadId: b.charge.chargeHeadId,
          taxRateBp: b.charge.taxRateBp,
          hsnSac: b.charge.hsnSac,
          lineDescription: b.charge.lineDescription,
          collectingEntityId: b.charge.collectingEntityId,
          roundOffEnabled: b.charge.roundOffEnabled,
          pricedOn: b.pricedOn ?? null,
        }
      : null,
    refundSplit: b.refundSplit
      ? {
          feeMinor: b.refundSplit.feeMinor.toString(),
          taxMinor: b.refundSplit.taxMinor.toString(),
          depositMinor: b.refundSplit.depositMinor.toString(),
          roundOffMinor: (b.refundSplit.roundOffMinor ?? 0n).toString(),
        }
      : null,
    // OQ-219: staff only.
    ...(view.staff === true && b.defaulterOverrideReason ? { defaulterOverrideReason: b.defaulterOverrideReason } : {}),
  };
}
