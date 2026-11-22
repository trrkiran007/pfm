import { BookingNotifier } from '@propsquare/application-bookings';

/** BR-COM-04: a notification send makes 3 retries (4 attempts), then dead-letters with an alert (ADR-0006). */
export const NOTIFICATION_ATTEMPTS = 4;
/** ADR-0006 default: 5 attempts with exponential backoff, for every other event. */
export const DEFAULT_EVENT_ATTEMPTS = 5;

const NOTIFIED_EVENT_TYPES = new Set<string>(BookingNotifier.eventTypes);

/**
 * m4: attempts of the job that delivers an event. The bookings notifier is the only consumer of the events it lists, so
 * those jobs use its retry policy; every other event keeps the default.
 */
export function notificationAttempts(eventType: string): number {
  return NOTIFIED_EVENT_TYPES.has(eventType) ? NOTIFICATION_ATTEMPTS : DEFAULT_EVENT_ATTEMPTS;
}
