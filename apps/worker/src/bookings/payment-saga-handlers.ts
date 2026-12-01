import {
  BOOKING_PAYMENT_CONSUMER,
  BOOKING_REVERSAL_CONSUMER,
  type BookingPaymentDecider,
} from '@propsquare/application-bookings';
import { BOOKING_SETTLEMENT_CONSUMER, type BookingSettlement } from '@propsquare/application-receivables';
import {
  BOOKINGS_EVENT_SCHEMAS,
  parseEventPayloadLeniently,
  PAYMENT_REVERSED_V1,
  PAYMENT_SUCCEEDED_V1,
  PaymentReversedPayloadSchema,
  PaymentSucceededPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { DEFAULT_EVENT_ATTEMPTS } from './notification-attempts';

/** I6 slice 4 (ADR-0006 step 5): the Bookings decisions Receivables settles or releases on. */
export const PAID_BOOKING_SETTLEMENT_EVENTS = [
  'bookings.booking.confirmed.v1',
  'bookings.booking.approved.v1',
  'bookings.booking.payment-unplaced.v1',
  'bookings.booking.rejected.v1',
  'bookings.booking.cancelled.v1',
  'bookings.booking.expired.v1',
] as const;

type Decider = Pick<BookingPaymentDecider, 'paymentSucceeded' | 'paymentReversed'>;
type Settlement = Pick<BookingSettlement, 'handle'>;

const propertyOf = (event: EventEnvelope): string => {
  if (event.propertyId === null) throw new Error(`event ${event.id} of ${event.type} must name its property`);
  return event.propertyId;
};

/**
 * I6 slice 4 (ADR-0006 steps 4 and 6; OQ-128, OQ-216, OQ-217): Bookings' consumers of the payment events. The payload is parsed
 * leniently with its contract schema (unknown keys ignored, known fields checked); a malformed one throws, so the queue retries it
 * and then dead-letters it with an alert. The decider is idempotent on the bookings inbox and one decision per payment id.
 */
export function bookingPaymentHandlers(decider: Decider): EventHandler[] {
  return [
    {
      consumer: BOOKING_PAYMENT_CONSUMER,
      eventType: PAYMENT_SUCCEEDED_V1,
      attempts: DEFAULT_EVENT_ATTEMPTS,
      async handle(event) {
        const parsed = parseEventPayloadLeniently(PaymentSucceededPayloadSchema, event.payload);
        if (!parsed.success) throw new Error(`malformed ${PAYMENT_SUCCEEDED_V1} payload for event ${event.id}`);
        await decider.paymentSucceeded({
          eventId: event.id,
          tenantId: event.tenantId,
          propertyId: propertyOf(event),
          payload: parsed.data,
        });
      },
    },
    {
      consumer: BOOKING_REVERSAL_CONSUMER,
      eventType: PAYMENT_REVERSED_V1,
      attempts: DEFAULT_EVENT_ATTEMPTS,
      async handle(event) {
        const parsed = parseEventPayloadLeniently(PaymentReversedPayloadSchema, event.payload);
        if (!parsed.success) throw new Error(`malformed ${PAYMENT_REVERSED_V1} payload for event ${event.id}`);
        await decider.paymentReversed({
          eventId: event.id,
          tenantId: event.tenantId,
          propertyId: propertyOf(event),
          payload: parsed.data,
        });
      },
    },
  ];
}

/**
 * I6 slice 4 (ADR-0006 step 5; AMN-04, OQ-212, OQ-240): Receivables' consumer of the Bookings decisions, one handler per type. The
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
      });
    },
  }));
}
