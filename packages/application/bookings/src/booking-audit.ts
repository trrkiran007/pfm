import type { Booking } from '@propsquare/domain-bookings';

/** The audit shape of a booking: identifiers, times, status and paise as strings; no names or free text (CLAUDE.md section 10). */
export const bookingAudit = (b: Booking) => ({
  amenityId: b.amenityId,
  unitId: b.unitId,
  memberId: b.memberId,
  startsAt: b.startsAt.toISOString(),
  endsAt: b.endsAt.toISOString(),
  headCount: b.headCount,
  status: b.status,
  feeMinor: b.feeMinor.toString(),
  taxMinor: b.taxMinor.toString(),
  depositMinor: b.depositMinor.toString(),
  termsHash: b.termsHash,
  createdByKind: b.createdByKind,
});
