/** Outbox event types of the bookings context (CLAUDE.md section 9, I3 plan "Events"). */
export const BookingEvents = {
  created: 'bookings.booking.created.v1',
  confirmed: 'bookings.booking.confirmed.v1',
  pendingApproval: 'bookings.booking.pending-approval.v1',
} as const;
