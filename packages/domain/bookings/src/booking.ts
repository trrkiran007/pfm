import { domainError, err, isUuid, ok, parseLocalDate, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { ApprovalMode, BookingMode } from './amenity';
import type { SlotView } from './availability';
import type { BookingChargeSnapshot } from './charge-terms';
import { amountNotPostable, BookingErrorCodes, invalidField, Issues } from './errors';
import type { BookingState } from './booking-state';
import type { CancellationTier } from './policy';

/**
 * I6 (OQ-213, OQ-214, OQ-215, 0092): how a paid booking is paid. `online` is the consumer's hosted checkout (slice 3) and
 * `account_credit` the consumer's usable credit (slice 4); `offline` and `add_to_invoice` are staff booking on behalf of a member
 * (slice 6, BKG-06).
 */
export const PAYMENT_OPTIONS = ['online', 'offline', 'account_credit', 'add_to_invoice'] as const;
export type PaymentOption = (typeof PAYMENT_OPTIONS)[number];

/**
 * I6 slice 3 (BKG-04, OQ-229, OQ-230): what a paid hold needs from the insert transaction: the option, the charge snapshot
 * priced before the transaction (never recomputed), the property-local day it was priced on, the transaction's injected
 * clock and the property's stored hold minutes.
 */
export interface HoldPayment {
  readonly option: PaymentOption;
  readonly charge: BookingChargeSnapshot | null;
  /** YYYY-MM-DD: the property-local day Receivables priced the charge on (OQ-230); stored as `priced_on` (OQ-235). */
  readonly pricedOn: string | null;
  readonly now: Date;
  readonly holdMinutes: number;
}

/**
 * BR-BKG-08 snapshot: the amenity settings that govern the booking, copied at creation. Later edits to the amenity
 * do not change this booking.
 */
export interface AmenitySnapshot {
  readonly mode: BookingMode;
  readonly slotMinutes: number;
  readonly bufferMinutes: number;
  readonly approvalMode: ApprovalMode;
}

export type CreatedByKind = 'consumer' | 'staff';

/** Who cancelled: the consumer or staff, or the property itself through a maintenance closure (AMN-09). */
export type CancelInitiator = 'consumer' | 'staff' | 'property';

export interface NewBookingInput {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly amenityId: string;
  readonly unitId: string | null;
  readonly memberId: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  /** End of the slot plus its buffer: the range the booking blocks (BR-BKG-01). */
  readonly blockedUntil: Date;
  readonly headCount: number;
  readonly exclusive: boolean;
  readonly approvalMode: ApprovalMode;
  /** Integer paise (BR-MNY-01). Tax is 0 until I4. */
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
  readonly depositMinor: bigint;
  /**
   * I6 slice 2 fix F8: the total of the priced charge snapshot (round-off included), stated by the interim paid refusal.
   * Absent for callers before I6, which state fee + tax + deposit.
   */
  readonly totalMinor?: bigint | undefined;
  readonly currency: string;
  /** SHA-256 hex of the terms the consumer accepted (BKG-02). */
  readonly termsHash: string;
  /** The canonical terms text the hash was computed over (kept for audit and dispute). */
  readonly canonicalTerms: string;
  /** BR-BKG-08: the cancellation tiers in force at creation; a later policy edit never changes the refund. */
  readonly cancellationTiers: readonly CancellationTier[];
  readonly amenitySnapshot: AmenitySnapshot;
  readonly createdByKind: CreatedByKind;
  /**
   * I6 slice 3 (BKG-04): how a paid selection is paid. Absent or null keeps the interim refusal (OQ-40); `online` by a consumer
   * opens a hold. A free selection takes none.
   */
  readonly payment?: HoldPayment | null | undefined;
  /**
   * I6 slice 7 (BR-BKG-06, OQ-219): the reason staff gave to override the defaulter block (already the trimmed value object);
   * absent or null when no block was overridden. Never on a consumer's booking.
   */
  readonly defaulterOverrideReason?: string | null | undefined;
}

/** I6 slice 5 (BR-BKG-05, OQ-209): the parts of a refund, integer paise (BR-MNY-01). */
export interface RefundSplit {
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
  readonly depositMinor: bigint;
  /**
   * I6 slice 5 fix (OQ-268, owner ruling R21): the charge's signed round-off line, present only when a full-basis refund returns it
   * (a property cancellation or closure, a rejection, a cancellation while pending approval); absent means 0. The parts and it sum
   * to the refund.
   */
  readonly roundOffMinor?: bigint;
}

/** A booking as the domain sees it. Money is integer paise. `status` follows section 12. */
export interface Booking {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly amenityId: string;
  readonly unitId: string | null;
  readonly memberId: string;
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly blockedUntil: Date;
  readonly headCount: number;
  readonly exclusive: boolean;
  readonly status: BookingState;
  /** BKG-04: when a held booking's hold lapses; null for every booking that is not a hold. */
  readonly holdExpiresAt: Date | null;
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
  readonly depositMinor: bigint;
  readonly refundMinor: bigint;
  readonly currency: string;
  readonly termsHash: string;
  readonly canonicalTerms: string;
  readonly amenitySnapshot: AmenitySnapshot;
  readonly cancellationTiers: readonly CancellationTier[];
  readonly createdByKind: CreatedByKind;
  readonly decisionReason: string | null;
  readonly cancelInitiator: CancelInitiator | null;
  readonly cancelReason: string | null;
  readonly version: number;
  /**
   * I6 slice 3 (0092, OQ-229, OQ-235): a paid booking's payment option, its charge snapshot (fixed at hold; the invoice posts
   * from it) and the property-local day it was priced on. Absent on free bookings and on bookings made before I6.
   */
  readonly paymentOption?: PaymentOption | null;
  readonly charge?: BookingChargeSnapshot | null;
  readonly pricedOn?: string | null;
  /** I6 slice 4 (OQ-217): when the payment of a confirmed booking was reversed; the booking stays confirmed. */
  readonly paymentReversedAt?: Date | null;
  /**
   * I6 slice 5 (BR-BKG-05, OQ-209, migration 0101): the refund a cancellation or rejection of a paid booking recorded, split into
   * its fee, tax and deposit parts (their sum is `refundMinor`); written once with the transition, never changed. Null for a free
   * booking and for every booking not cancelled or rejected.
   */
  readonly refundSplit?: RefundSplit | null;
  /**
   * I6 slice 7 (BR-BKG-06, OQ-219, 0092): the reason staff gave to override the defaulter block at creation; present only on a
   * booking created with an override (shown to staff only, never on `/me`).
   */
  readonly defaulterOverrideReason?: string;
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * BKG-03 / BR-BKG-08: the booking created by a valid request. A free booking is confirmed at once, or waits as
 * pending approval when the amenity needs staff approval. A booking with any charge is held for payment when a consumer
 * pays online (BKG-04, I6 slice 3); any other payment option is refused until its slice is built (OQ-40).
 */
export function createBooking(input: NewBookingInput): Result<Booking, DomainError> {
  const issues = new Issues();
  for (const field of ['id', 'tenantId', 'propertyId', 'amenityId', 'memberId'] as const) {
    if (!isUuid(input[field])) issues.add(field, 'must be a UUID');
  }
  if (input.unitId !== null && !isUuid(input.unitId)) issues.add('unitId', 'must be a UUID or null');
  // OQ-219: only staff override the defaulter block, with the value object's reason (1 to 300 characters, trimmed).
  const override = input.defaulterOverrideReason ?? null;
  if (override !== null) {
    const length = [...override].length;
    if (input.createdByKind !== 'staff')
      issues.add('defaulterOverrideReason', 'only staff override the defaulter block');
    else if (override !== override.trim() || length < 1 || length > 300)
      issues.add('defaulterOverrideReason', 'must be 1 to 300 characters');
  }
  if (!(input.startsAt.getTime() < input.endsAt.getTime())) issues.add('endsAt', 'must be after the start');
  if (input.blockedUntil.getTime() < input.endsAt.getTime()) issues.add('blockedUntil', 'must not be before the end');
  if (!Number.isInteger(input.headCount) || input.headCount < 1)
    issues.add('headCount', 'must be a whole number of at least 1');
  if (input.exclusive && input.headCount !== 1) issues.add('headCount', 'an exclusive amenity books one head');
  if (input.currency !== 'INR') issues.add('currency', 'only INR is supported in this release');
  if (!HEX64.test(input.termsHash)) issues.add('termsHash', 'must be a SHA-256 hex digest');
  for (const [field, v] of [
    ['feeMinor', input.feeMinor],
    ['taxMinor', input.taxMinor],
    ['depositMinor', input.depositMinor],
  ] as const) {
    if (v < 0n) issues.add(field, 'must not be negative');
  }
  if (issues.failed) return issues.result({} as Booking);

  const charged = input.feeMinor + input.taxMinor + input.depositMinor;
  const payment = input.payment ?? null;
  if (charged === 0n) {
    if (payment !== null) return invalidField('paymentOption', 'a free booking has no payment option');
  } else {
    // OQ-40: a selection naming no option keeps the interim refusal, and so does an option its booker may not use.
    // I6 slice 4 (OQ-213): a consumer's account-credit selection is held like an online one, then paid from credit.
    // I6 slice 6 (BKG-06, OQ-214, OQ-215): staff hold a member's slot while Receivables records the offline payment or the
    // add-to-invoice charge; consumers never use those two, and staff never open the booker's online or credit payment.
    const holdable = payment !== null && HOLDABLE[input.createdByKind].has(payment.option);
    if (payment === null || !holdable) {
      return err(
        domainError(
          BookingErrorCodes.PAID_BOOKING_NOT_AVAILABLE,
          'Paid bookings are not available yet; the quote has a charge',
          [{ totalMinor: (input.totalMinor ?? charged).toString() }],
        ),
      );
    }
    return holdPaid(input, payment);
  }
  return ok({
    ...bookingOf(input),
    status: input.approvalMode === 'staff_approval' ? 'pending_approval' : 'confirmed',
    holdExpiresAt: null,
  });
}

const MINUTE_MS = 60_000;

/** The payment options each booker may hold a paid selection with (OQ-40, OQ-213, OQ-214, OQ-215). */
const HOLDABLE: Readonly<Record<CreatedByKind, ReadonlySet<PaymentOption>>> = {
  consumer: new Set<PaymentOption>(['online', 'account_credit']),
  staff: new Set<PaymentOption>(['offline', 'add_to_invoice']),
};

const chargeMismatch = (field: string): DomainError =>
  domainError(BookingErrorCodes.BOOKING_CHARGE_INVARIANT, 'The booking charge does not match the quote', [
    { field, message: 'the stored snapshot is the charge the quote priced' },
  ]);

/**
 * BKG-04 / BR-BKG-08 / OQ-229 / OQ-213: a consumer's paid hold (online, or account credit since slice 4). `held` until the injected clock plus the property's hold minutes;
 * the charge snapshot is the one the quote priced (same fee, tax, deposit and total) and is stored as it is.
 */
function holdPaid(input: NewBookingInput, payment: HoldPayment): Result<Booking, DomainError> {
  if (!Number.isInteger(payment.holdMinutes) || payment.holdMinutes < 1 || payment.holdMinutes > 60)
    return invalidField('holdMinutes', 'must be 1 to 60 minutes');
  let pricedOn: string;
  try {
    pricedOn = parseLocalDate(payment.pricedOn ?? '');
  } catch {
    return invalidField('pricedOn', 'must be a calendar date (YYYY-MM-DD)');
  }
  const c = payment.charge;
  if (c === null) return err(chargeMismatch('charge'));
  if (c.feeMinor !== input.feeMinor) return err(chargeMismatch('fee'));
  if (c.taxMinor !== input.taxMinor) return err(chargeMismatch('tax'));
  if (c.depositMinor !== input.depositMinor) return err(chargeMismatch('deposit'));
  const total = input.totalMinor ?? c.feeMinor + c.taxMinor + c.depositMinor + c.roundOffMinor;
  if (c.totalMinor !== total || c.totalMinor !== c.feeMinor + c.taxMinor + c.depositMinor + c.roundOffMinor)
    return err(chargeMismatch('total'));
  // Fix F5 (owner ruling R16): a hold always has something to pay.
  if (c.totalMinor < 1n) return err(amountNotPostable());
  return ok({
    ...bookingOf(input),
    status: 'held',
    holdExpiresAt: new Date(payment.now.getTime() + payment.holdMinutes * MINUTE_MS),
    paymentOption: payment.option,
    charge: { ...c },
    pricedOn,
  });
}

/** The fields every new booking shares (BR-BKG-08 snapshot); status and hold are set by the caller. */
function bookingOf(input: NewBookingInput): Omit<Booking, 'status' | 'holdExpiresAt'> {
  return {
    id: input.id,
    tenantId: input.tenantId,
    propertyId: input.propertyId,
    amenityId: input.amenityId,
    unitId: input.unitId,
    memberId: input.memberId,
    startsAt: input.startsAt,
    endsAt: input.endsAt,
    blockedUntil: input.blockedUntil,
    headCount: input.headCount,
    exclusive: input.exclusive,
    feeMinor: input.feeMinor,
    taxMinor: input.taxMinor,
    depositMinor: input.depositMinor,
    refundMinor: 0n,
    currency: input.currency,
    termsHash: input.termsHash,
    canonicalTerms: input.canonicalTerms,
    amenitySnapshot: { ...input.amenitySnapshot },
    cancellationTiers: input.cancellationTiers.map((t) => ({ ...t })),
    createdByKind: input.createdByKind,
    decisionReason: null,
    cancelInitiator: null,
    cancelReason: null,
    version: 1,
    ...(input.defaulterOverrideReason ? { defaulterOverrideReason: input.defaulterOverrideReason } : {}),
  };
}

/**
 * OQ-218 (fix F3): the whole seconds left on a hold at `now` (the injected clock), rounded down and never below 0. The client
 * closes hosted checkout after this many seconds; at 0 it must not open checkout.
 */
export function holdSecondsLeft(expiresAt: Date, now: Date): number {
  return Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
}

/** OQ-218: what the payment order of a live online hold needs: the snapshot total and entity, and the remaining hold. */
export interface OrderableHold {
  readonly totalMinor: bigint;
  readonly collectingEntityId: string;
  readonly holdExpiresAt: Date;
  /** The client's checkout timeout: the remaining hold in whole seconds (rounded down, at least 1). */
  readonly remainingSeconds: number;
}

/**
 * BKG-04 / OQ-218 / OQ-235: the payment order may be opened only for a consumer's online hold that is still live at `now` (the
 * injected clock). A hold that has lapsed (with less than a whole second left, at its expiry instant or after) or was expired
 * is HOLD_EXPIRED (409): the client re-quotes. A booking with no online payment, or in any other state, is INVALID_STATE.
 */
export function orderableHold(b: Booking, now: Date): Result<OrderableHold, DomainError> {
  if (b.paymentOption !== 'online' || !b.charge) {
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'This booking is not paid online', [{ entity: 'Booking' }]),
    );
  }
  const expiresAt = b.holdExpiresAt;
  const remainingSeconds = expiresAt ? holdSecondsLeft(expiresAt, now) : 0;
  if (b.status === 'expired' || (b.status === 'held' && remainingSeconds < 1)) {
    return err(domainError(BookingErrorCodes.HOLD_EXPIRED, 'The hold on this slot has expired; quote again'));
  }
  if (b.status !== 'held' || !expiresAt) {
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, 'This booking has no payment to open', [
        { entity: 'Booking', status: b.status },
      ]),
    );
  }
  return ok({
    totalMinor: b.charge.totalMinor,
    collectingEntityId: b.charge.collectingEntityId,
    holdExpiresAt: expiresAt,
    remainingSeconds,
  });
}

/**
 * BKG-02: the terms the consumer accepted must be the terms that are current now. Missing acceptance is 400
 * TERMS_NOT_ACCEPTED; a different hash means the price, rules or policy changed since the quote, 409 TERMS_CHANGED.
 */
export function checkAcceptedTerms(accepted: string | null | undefined, current: string): Result<true, DomainError> {
  if (accepted === undefined || accepted === null || accepted === '') {
    return err(domainError(BookingErrorCodes.TERMS_NOT_ACCEPTED, 'The booking terms must be accepted first'));
  }
  if (accepted !== current) {
    return err(
      domainError(BookingErrorCodes.TERMS_CHANGED, 'The booking terms changed since the quote; review them again'),
    );
  }
  return ok(true as const);
}

const WINDOW_REASONS = new Set(['past', 'too_soon', 'outside_window']);

/**
 * BR-BKG-01 / BR-BKG-02 / BR-BKG-07: the slots of a request are decided against the availability view. Window
 * reasons (past, minimum notice, advance window) are OUTSIDE_BOOKING_WINDOW; other unavailability is
 * SLOT_UNAVAILABLE; an exclusive slot already taken is BOOKING_SLOT_TAKEN (409); a shared slot without enough
 * seats is CAPACITY_EXCEEDED (422). Unavailability is checked first, so the answer does not depend on slot order.
 */
export function decideSlotAvailability(
  views: readonly SlotView[],
  request: { readonly mode: BookingMode; readonly headCount: number },
): Result<true, DomainError> {
  for (const v of views) {
    if (v.state !== 'unavailable') continue;
    const window = v.reason !== null && WINDOW_REASONS.has(v.reason);
    return err(
      domainError(
        window ? BookingErrorCodes.OUTSIDE_BOOKING_WINDOW : BookingErrorCodes.SLOT_UNAVAILABLE,
        window ? 'The slot is outside the booking window' : 'The selected slot is not available',
        [{ startsAt: v.startsAt.toISOString(), reason: v.reason }],
      ),
    );
  }
  for (const v of views) {
    if (request.mode === 'exclusive') {
      if (v.state === 'taken') {
        return err(
          domainError(BookingErrorCodes.BOOKING_SLOT_TAKEN, 'The slot was just booked by someone else', [
            { startsAt: v.startsAt.toISOString() },
          ]),
        );
      }
      continue;
    }
    const remaining = v.remainingCapacity ?? 0;
    if (remaining < request.headCount) {
      return err(
        domainError(BookingErrorCodes.CAPACITY_EXCEEDED, 'Not enough places left in this slot', [
          { startsAt: v.startsAt.toISOString(), remaining, requested: request.headCount },
        ]),
      );
    }
  }
  return ok(true as const);
}
