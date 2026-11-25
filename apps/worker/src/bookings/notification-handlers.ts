import { BOOKING_NOTIFIER_CONSUMER, BookingNotifier } from '@propsquare/application-bookings';
import { BOOKINGS_EVENT_SCHEMAS, type EventEnvelope } from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { NOTIFICATION_ATTEMPTS } from './notification-attempts';

/**
 * One registration per bookings event type the notifier subscribes to. The payload is parsed with the contract schema
 * of its type before the use case sees it; a malformed payload throws, so BullMQ retries and then dead-letters it.
 */
export class BookingNotificationHandler implements EventHandler {
  readonly consumer = BOOKING_NOTIFIER_CONSUMER;
  /** BR-COM-04: the notifier's own budget (3 retries), kept on its consumer, not on the event type. */
  readonly attempts = NOTIFICATION_ATTEMPTS;

  constructor(
    readonly eventType: string,
    private readonly notifier: BookingNotifier,
  ) {}

  async handle(event: EventEnvelope): Promise<void> {
    const schema = BOOKINGS_EVENT_SCHEMAS[this.eventType];
    const parsed = schema?.safeParse(event.payload);
    if (!parsed?.success) throw new Error(`malformed ${this.eventType} payload for event ${event.id}`);
    await this.notifier.handle({
      eventId: event.id,
      eventType: event.type,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      payload: parsed.data as Parameters<BookingNotifier['handle']>[0]['payload'],
    });
  }
}

export function bookingNotificationHandlers(notifier: BookingNotifier): EventHandler[] {
  return BookingNotifier.eventTypes.map((t) => new BookingNotificationHandler(t, notifier));
}
