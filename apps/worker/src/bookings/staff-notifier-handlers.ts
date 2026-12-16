import {
  BOOKING_STAFF_NOTIFIER_CONSUMER,
  BookingEvents,
  type BookingStaffNotifier,
} from '@propsquare/application-bookings';
import { BOOKINGS_EVENT_SCHEMAS, parseEventPayloadLeniently, type EventEnvelope } from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { NOTIFICATION_ATTEMPTS } from './notification-attempts';

/**
 * I7 slice 5 (COM-02, OQ-261, OQ-332): the bookings staff notifier on pending-approval.v1 and payment-reversed.v1, on its own
 * consumer (BookingNotifier's member notices are unchanged). Each payload is parsed with its contract schema first; a malformed
 * one throws so the queue retries and then dead-letters it (BR-COM-04).
 */
class BookingStaffHandler implements EventHandler {
  readonly consumer = BOOKING_STAFF_NOTIFIER_CONSUMER;
  readonly attempts = NOTIFICATION_ATTEMPTS;

  constructor(
    readonly eventType: string,
    private readonly notifier: BookingStaffNotifier,
  ) {}

  async handle(event: EventEnvelope): Promise<void> {
    // R32 m4 (OQ-128): parsed leniently, like the other notifier consumers (an additive producer field never dead-letters).
    const schema = BOOKINGS_EVENT_SCHEMAS[this.eventType];
    const parsed = schema ? parseEventPayloadLeniently(schema, event.payload) : null;
    if (!parsed?.success) throw new Error(`malformed ${this.eventType} payload for event ${event.id}`);
    const base = { eventId: event.id, tenantId: event.tenantId, propertyId: event.propertyId };
    if (this.eventType === BookingEvents.paymentReversed) {
      const p = parsed.data as { bookingId: string; paymentId: string };
      await this.notifier.handlePaymentReversed({
        ...base,
        payload: { bookingId: p.bookingId, paymentId: p.paymentId },
      });
      return;
    }
    await this.notifier.handlePendingApproval({
      ...base,
      eventType: event.type,
      payload: parsed.data as Parameters<BookingStaffNotifier['handlePendingApproval']>[0]['payload'],
    });
  }
}

export function bookingStaffHandlers(notifier: BookingStaffNotifier): EventHandler[] {
  return [BookingEvents.pendingApproval, BookingEvents.paymentReversed].map(
    (t) => new BookingStaffHandler(t, notifier),
  );
}
