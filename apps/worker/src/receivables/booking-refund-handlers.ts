import {
  BOOKING_REFUND_CONSUMER,
  BOOKING_REFUND_DUE_EVENT,
  type BookingRefunds,
} from '@propsquare/application-receivables';
import { BOOKINGS_EVENT_SCHEMAS, parseEventPayloadLeniently, type EventEnvelope } from '@propsquare/contracts';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';
import type { EventHandler } from '../dispatcher';

type Refunds = Pick<BookingRefunds, 'handle'>;

/**
 * I6 slice 5 (BR-BKG-05, OQ-210, ADR-0006): Receivables' consumer of `bookings.booking.refund-due.v1`. The payload is parsed
 * leniently with the bookings registry schema; a malformed one or one without a property throws (retried, then dead-lettered).
 * A refund that arrives before its confirmation's settlement throws `BookingRefundNotReady` inside the use case and is retried.
 */
export function bookingRefundHandlers(refunds: Refunds): EventHandler[] {
  return [
    {
      consumer: BOOKING_REFUND_CONSUMER,
      eventType: BOOKING_REFUND_DUE_EVENT,
      attempts: DEFAULT_EVENT_ATTEMPTS,
      async handle(event: EventEnvelope) {
        const schema = BOOKINGS_EVENT_SCHEMAS[BOOKING_REFUND_DUE_EVENT];
        const parsed = schema ? parseEventPayloadLeniently(schema, event.payload) : null;
        if (!parsed?.success) throw new Error(`malformed ${BOOKING_REFUND_DUE_EVENT} payload for event ${event.id}`);
        if (event.propertyId === null) throw new Error(`event ${event.id} of ${event.type} must name its property`);
        await refunds.handle({
          eventId: event.id,
          tenantId: event.tenantId,
          propertyId: event.propertyId,
          payload: parsed.data as Record<string, unknown>,
        });
      },
    },
  ];
}
