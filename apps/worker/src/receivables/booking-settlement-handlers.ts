import { BOOKING_SETTLEMENT_CONSUMER, type BookingSettlement } from '@propsquare/application-receivables';
import { BOOKINGS_EVENT_SCHEMAS, parseEventPayloadLeniently, type EventEnvelope } from '@propsquare/contracts';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';
import type { EventHandler } from '../dispatcher';

/** I6 slice 4 (ADR-0006 step 5): the Bookings decisions Receivables settles or releases on. */
export const PAID_BOOKING_SETTLEMENT_EVENTS = [
  'bookings.booking.confirmed.v1',
  'bookings.booking.approved.v1',
  'bookings.booking.payment-unplaced.v1',
  'bookings.booking.rejected.v1',
  'bookings.booking.cancelled.v1',
  'bookings.booking.expired.v1',
] as const;

type Settlement = Pick<BookingSettlement, 'handle'>;

const propertyOf = (event: EventEnvelope): string => {
  if (event.propertyId === null) throw new Error(`event ${event.id} of ${event.type} must name its property`);
  return event.propertyId;
};

/**
 * I6 slice 4 (ADR-0006 step 5; AMN-04, OQ-212, OQ-240), moved here by fix F8 (architect m7): Receivables' consumer of the Bookings decisions, one handler per type. The
 * payload is parsed leniently with the bookings registry schema of its type; a malformed one throws (retried, then dead-lettered).
 * A booking invoice that cannot be posted is an explicit, alerted outcome inside the settlement, never a retry.
 */
export function bookingSettlementHandlers(settlement: Settlement): EventHandler[] {
  return PAID_BOOKING_SETTLEMENT_EVENTS.map((eventType) => ({
    consumer: BOOKING_SETTLEMENT_CONSUMER,
    eventType,
    attempts: DEFAULT_EVENT_ATTEMPTS,
    async handle(event: EventEnvelope) {
      const schema = BOOKINGS_EVENT_SCHEMAS[eventType];
      const parsed = schema ? parseEventPayloadLeniently(schema, event.payload) : null;
      if (!parsed?.success) throw new Error(`malformed ${eventType} payload for event ${event.id}`);
      await settlement.handle({
        eventId: event.id,
        eventType,
        tenantId: event.tenantId,
        propertyId: propertyOf(event),
        payload: parsed.data as Record<string, unknown>,
        // I6 slice 6 fix F2 (R26, OQ-281): the add-to-invoice due date is reckoned from the decision's own day.
        occurredAt: event.occurredAt,
      });
    },
  }));
}
