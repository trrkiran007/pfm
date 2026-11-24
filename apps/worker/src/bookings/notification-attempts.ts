import { BookingNotifier } from '@propsquare/application-bookings';
import { ReceivablesNotifier } from '@propsquare/application-receivables';

/** BR-COM-04: a notification send makes 3 retries (4 attempts), then dead-letters with an alert (ADR-0006). */
export const NOTIFICATION_ATTEMPTS = 4;
/** ADR-0006 default: 5 attempts with exponential backoff, for every other event. */
export const DEFAULT_EVENT_ATTEMPTS = 5;

/** The notifiers of the bookings and of the receivables context: their events are retried 3 times, then dead-lettered. */
const NOTIFIED_EVENT_TYPES = new Set<string>([...BookingNotifier.eventTypes, ...ReceivablesNotifier.eventTypes]);

/**
 * m4: attempts of the job that delivers an event. The bookings notifier is the only consumer of the events it lists, so
 * those jobs use its retry policy; every other event keeps the default.
 */
export function notificationAttempts(eventType: string): number {
  return NOTIFIED_EVENT_TYPES.has(eventType) ? NOTIFICATION_ATTEMPTS : DEFAULT_EVENT_ATTEMPTS;
}
