import type { Booking } from '@propsquare/domain-bookings';

/** Outbox event types of the bookings context (CLAUDE.md section 9, I3 plan "Events"). */
export const BookingEvents = {
  created: 'bookings.booking.created.v1',
  confirmed: 'bookings.booking.confirmed.v1',
  pendingApproval: 'bookings.booking.pending-approval.v1',
  approved: 'bookings.booking.approved.v1',
  rejected: 'bookings.booking.rejected.v1',
  /** BKG-08: reason and initiator in the payload; refund in minor units. */
  cancelled: 'bookings.booking.cancelled.v1',
  checkedIn: 'bookings.booking.checked-in.v1',
  completed: 'bookings.booking.completed.v1',
  noShow: 'bookings.booking.no-show.v1',
  /** BKG-04: a held booking whose hold lapsed was expired by the stale-hold sweep. */
  expired: 'bookings.booking.expired.v1',
  /** BKG-10: one reminder is due for a confirmed booking (emitted by the reminder dispatcher, consumed by notifications). */
  reminderDue: 'bookings.booking.reminder-due.v1',
  /** AMN-09: one closure of an amenity period. */
  amenityClosed: 'bookings.amenity.closed.v1',
} as const;

export const bookingPayload = (b: Booking): Record<string, unknown> => ({
  bookingId: b.id,
  amenityId: b.amenityId,
  memberId: b.memberId,
  unitId: b.unitId,
  startsAt: b.startsAt.toISOString(),
  endsAt: b.endsAt.toISOString(),
  headCount: b.headCount,
  status: b.status,
  createdByKind: b.createdByKind,
});

/** Event payload of a lifecycle transition: identifiers, status, initiator and refund (no free text, CLAUDE.md section 10). */
export const lifecyclePayload = (b: Booking): Record<string, unknown> => ({
  ...bookingPayload(b),
  cancelInitiator: b.cancelInitiator,
  refundMinor: b.refundMinor.toString(),
});
