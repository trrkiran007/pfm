import type { Booking } from '@propsquare/domain-bookings';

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

export function toBookingDto(b: Booking): BookingDto {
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
  };
}
