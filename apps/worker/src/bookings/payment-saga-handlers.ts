import {
  BOOKING_PAYMENT_CONSUMER,
  BOOKING_REVERSAL_CONSUMER,
  BOOKING_UNPLACED_NOTICE_CONSUMER,
  type BookingPaymentDecider,
} from '@propsquare/application-bookings';
import {
  BOOKING_PAYMENT_UNPLACED_V1,
  BOOKINGS_EVENT_SCHEMAS,
  parseEventPayloadLeniently,
  PAYMENT_REVERSED_V1,
  PAYMENT_SUCCEEDED_V1,
  PaymentReversedPayloadSchema,
  PaymentSucceededPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { DEFAULT_EVENT_ATTEMPTS, NOTIFICATION_ATTEMPTS } from './notification-attempts';

type Decider = Pick<BookingPaymentDecider, 'paymentSucceeded' | 'paymentReversed'>;
type Notice = Pick<BookingPaymentDecider, 'notifyUnplaced'>;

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
 * Fix F12 (BKG-10, OQ-261): the payer's notice of an unplaced booking payment, from the committed
 * `bookings.booking.payment-unplaced.v1` (the notification retry budget, BR-COM-04). The payload is parsed leniently with its
 * contract schema; a malformed one or one without a property throws (retried, then dead-lettered). Idempotent on the bookings inbox.
 */
export function bookingUnplacedNoticeHandlers(decider: Notice): EventHandler[] {
  return [
    {
      consumer: BOOKING_UNPLACED_NOTICE_CONSUMER,
      eventType: BOOKING_PAYMENT_UNPLACED_V1,
      attempts: NOTIFICATION_ATTEMPTS,
      async handle(event) {
        const schema = BOOKINGS_EVENT_SCHEMAS[BOOKING_PAYMENT_UNPLACED_V1]!;
        const parsed = parseEventPayloadLeniently(schema, event.payload);
        if (!parsed.success) throw new Error(`malformed ${BOOKING_PAYMENT_UNPLACED_V1} payload for event ${event.id}`);
        await decider.notifyUnplaced({
          eventId: event.id,
          tenantId: event.tenantId,
          propertyId: propertyOf(event),
          payload: parsed.data as Parameters<Notice['notifyUnplaced']>[0]['payload'],
        });
      },
    },
  ];
}
