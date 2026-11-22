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
  };
}
