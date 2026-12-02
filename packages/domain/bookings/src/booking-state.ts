import { defineStateMachine, domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { BookingErrorCodes } from './errors';

/** Section 12 booking states (CLAUDE.md). */
export const BOOKING_STATES = [
  'held',
  'pending_approval',
  'confirmed',
  'checked_in',
  'completed',
  'no_show',
  'cancelled',
  'rejected',
  'expired',
] as const;
export type BookingState = (typeof BOOKING_STATES)[number];

/**
 * Who asks for a transition. Only the payment-event handler (I6) may move an expired hold to confirmed (OQ-09) or, on a
 * staff-approval amenity, to pending approval (OQ-256, owner ruling R18); every other caller uses the default.
 */
export type TransitionTrigger = 'payment_event' | 'staff' | 'consumer' | 'system';

/**
 * Legal edges of the section 12 booking machine, with the OQ-10 additions (held and pending approval may be
 * cancelled). `expired -> confirmed` is handled below because OQ-09 restricts it to one trigger.
 */
const machine = defineStateMachine<BookingState>('Booking', {
  held: ['confirmed', 'pending_approval', 'expired', 'cancelled'],
  pending_approval: ['confirmed', 'rejected', 'cancelled'],
  confirmed: ['checked_in', 'cancelled', 'no_show'],
  checked_in: ['completed'],
  completed: [],
  no_show: [],
  cancelled: [],
  rejected: [],
  expired: [],
});

/** BKG-08 / section 12: the transition is legal, or INVALID_STATE (409). Pure; one test per edge. */
export function transitionBooking(
  from: BookingState,
  to: BookingState,
  trigger: TransitionTrigger = 'staff',
): Result<BookingState, DomainError> {
  if (from === 'expired' && (to === 'confirmed' || to === 'pending_approval')) {
    if (trigger === 'payment_event') return ok(to);
    return err(
      domainError(BookingErrorCodes.INVALID_STATE, `Booking cannot move from expired to ${to} outside a payment`, [
        { entity: 'Booking', from, to, trigger },
      ]),
    );
  }
  return machine.transition(from, to);
}
