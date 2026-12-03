import {
  BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER,
  BOOKING_DEPOSIT_NOTICE_CONSUMER,
  BOOKING_PAYMENT_CONSUMER,
  BOOKING_REFUND_NOTICE_CONSUMER,
  BOOKING_REVERSAL_CONSUMER,
  BOOKING_UNPLACED_NOTICE_CONSUMER,
  type BookingPaymentDecider,
} from '@propsquare/application-bookings';
import {
  BOOKING_PAYMENT_UNPLACED_V1,
  BOOKING_REFUND_CREDITED_V1,
  BookingRefundCreditedPayloadSchema,
  BOOKINGS_EVENT_SCHEMAS,
  DEPOSIT_RELEASED_V1,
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
type RefundNotice = Pick<BookingPaymentDecider, 'notifyRefundCredited'>;
type DepositNotice = Pick<BookingPaymentDecider, 'notifyDepositReleased' | 'notifyDepositForfeited'>;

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

/**
 * I6 slice 5 (BKG-10 paid, OQ-210): the member's "refund credited" notice, from the committed
 * `receivables.booking-refund.credited.v1` (the notification retry budget, BR-COM-04). Parsed leniently with its contract schema; a
 * malformed one or one without a property throws (retried, then dead-lettered). Idempotent on the bookings inbox.
 */
export function bookingRefundNoticeHandlers(decider: RefundNotice): EventHandler[] {
  return [
    {
      consumer: BOOKING_REFUND_NOTICE_CONSUMER,
      eventType: BOOKING_REFUND_CREDITED_V1,
      attempts: NOTIFICATION_ATTEMPTS,
      async handle(event) {
        const parsed = parseEventPayloadLeniently(BookingRefundCreditedPayloadSchema, event.payload);
        if (!parsed.success) throw new Error(`malformed ${BOOKING_REFUND_CREDITED_V1} payload for event ${event.id}`);
        await decider.notifyRefundCredited({
          eventId: event.id,
          tenantId: event.tenantId,
          propertyId: propertyOf(event),
          payload: parsed.data as Parameters<RefundNotice['notifyRefundCredited']>[0]['payload'],
        });
      },
    },
  ];
}

/**
 * I6 slice 8 (BKG-10, BKG-12): the member's deposit notices (the notification retry budget, BR-COM-04): "deposit released" from
 * the committed `receivables.booking-refund.credited.v1` (origin deposit_release; another origin is skipped), and "deposit
 * forfeited" from the committed `bookings.deposit.released.v1` (state forfeited: Receivables credits nothing then; another state is
 * skipped). Parsed leniently with their contract schemas; a malformed one or one without a property throws (retried, then
 * dead-lettered). Each is idempotent on its own bookings inbox consumer.
 */
export function bookingDepositNoticeHandlers(decider: DepositNotice): EventHandler[] {
  return [
    {
      consumer: BOOKING_DEPOSIT_NOTICE_CONSUMER,
      eventType: BOOKING_REFUND_CREDITED_V1,
      attempts: NOTIFICATION_ATTEMPTS,
      async handle(event) {
        const parsed = parseEventPayloadLeniently(BookingRefundCreditedPayloadSchema, event.payload);
        if (!parsed.success) throw new Error(`malformed ${BOOKING_REFUND_CREDITED_V1} payload for event ${event.id}`);
        await decider.notifyDepositReleased({
          eventId: event.id,
          tenantId: event.tenantId,
          propertyId: propertyOf(event),
          payload: parsed.data as Parameters<DepositNotice['notifyDepositReleased']>[0]['payload'],
        });
      },
    },
    {
      consumer: BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER,
      eventType: DEPOSIT_RELEASED_V1,
      attempts: NOTIFICATION_ATTEMPTS,
      async handle(event) {
        const schema = BOOKINGS_EVENT_SCHEMAS[DEPOSIT_RELEASED_V1]!;
        const parsed = parseEventPayloadLeniently(schema, event.payload);
        if (!parsed.success) throw new Error(`malformed ${DEPOSIT_RELEASED_V1} payload for event ${event.id}`);
        await decider.notifyDepositForfeited({
          eventId: event.id,
          tenantId: event.tenantId,
          propertyId: propertyOf(event),
          payload: parsed.data as Parameters<DepositNotice['notifyDepositForfeited']>[0]['payload'],
        });
      },
    },
  ];
}
