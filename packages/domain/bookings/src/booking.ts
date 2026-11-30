import { domainError, err, isUuid, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { ApprovalMode, BookingMode } from './amenity';
import type { SlotView } from './availability';
import { BookingErrorCodes, Issues } from './errors';
import type { BookingState } from './booking-state';
import type { CancellationTier } from './policy';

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
}

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * BKG-03 / BR-BKG-08: the booking created by a valid request. A free booking is confirmed at once, or waits as
 * pending approval when the amenity needs staff approval. A booking with any charge is refused until I6 (OQ-40).
 */
export function createBooking(input: NewBookingInput): Result<Booking, DomainError> {
  const issues = new Issues();
  for (const field of ['id', 'tenantId', 'propertyId', 'amenityId', 'memberId'] as const) {
    if (!isUuid(input[field])) issues.add(field, 'must be a UUID');
  }
  if (input.unitId !== null && !isUuid(input.unitId)) issues.add('unitId', 'must be a UUID or null');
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
  if (charged > 0n) {
    return err(
      domainError(
        BookingErrorCodes.PAID_BOOKING_NOT_AVAILABLE,
        'Paid bookings are not available yet; the quote has a charge',
        [{ totalMinor: (input.totalMinor ?? charged).toString() }],
      ),
    );
  }

  return ok({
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
    status: input.approvalMode === 'staff_approval' ? 'pending_approval' : 'confirmed',
    holdExpiresAt: null,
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
