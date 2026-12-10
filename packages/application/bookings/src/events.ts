import type { Booking } from '@propsquare/domain-bookings';

/**
 * I6 slice 4 (AMN-04, OQ-208, OQ-213, ADR-0006 step 5): the charge facts a paid confirmation or approval carries, so Receivables
 * settles the booking invoice: the booking's account, the option, the head (absent when there is no fee), the rate and the money
 * in paise. Empty for a free booking.
 */
export const chargeFacts = (b: Booking, accountId: string | null): Record<string, unknown> => {
  if (!b.charge || !b.paymentOption || accountId === null) return {};
  return {
    accountId,
    paymentOption: b.paymentOption,
    ...(b.charge.chargeHeadId ? { chargeHeadId: b.charge.chargeHeadId } : {}),
    taxRateBp: b.charge.taxRateBp,
    feeMinor: b.charge.feeMinor.toString(),
    taxMinor: b.charge.taxMinor.toString(),
    roundOffMinor: b.charge.roundOffMinor.toString(),
    depositMinor: b.charge.depositMinor.toString(),
  };
};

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
  /** I6 slice 4 (BR-BKG-03, OQ-216): a booking payment that confirmed nothing; the money stays account credit. */
  paymentUnplaced: 'bookings.booking.payment-unplaced.v1',
  /** I6 slice 4 fix F12 (owner ruling R20, OQ-261): the payment of a confirmed booking was reversed (flag written with it). */
  paymentReversed: 'bookings.booking.payment-reversed.v1',
  /** I6 slice 5 (BR-BKG-05, OQ-210): the refund a cancelled or rejected paid booking is due; Receivables credits it. */
  refundDue: 'bookings.booking.refund-due.v1',
  /** I6 slice 8 (BKG-12, OQ-220): a deposit decision (staff or the flag-off sweep); Receivables credits the release. */
  depositReleased: 'bookings.deposit.released.v1',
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
