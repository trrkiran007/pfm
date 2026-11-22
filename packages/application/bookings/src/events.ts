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
  /** AMN-09: one closure of an amenity period. */
  amenityClosed: 'bookings.amenity.closed.v1',
} as const;
