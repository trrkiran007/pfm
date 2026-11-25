import { BookingEvents } from '@propsquare/application-bookings';
import { describe, expect, it } from 'vitest';
import { INVOICE_POSTED_V1 } from '@propsquare/contracts';
import { notificationAttempts } from './notification-attempts';

/** BR-COM-04: notification sends make 3 retries (4 attempts) and then dead-letter with an alert; other jobs keep 5. */
describe('BR-COM-04 notification retry policy (m4)', () => {
  it('BR-COM-04: Given each bookings event the notifier consumes, Then its job gets 4 attempts', () => {
    for (const type of [BookingEvents.confirmed, BookingEvents.cancelled, BookingEvents.reminderDue]) {
      expect(notificationAttempts(type), type).toBe(4);
    }
  });

  it('BR-COM-04 (BIL-06): Given the invoice-issued event the receivables notifier consumes, Then its job gets 4 attempts', () => {
    expect(notificationAttempts(INVOICE_POSTED_V1)).toBe(4);
  });

  it('BR-COM-04: Given an event no notifier consumes, Then its job keeps the default 5 attempts (ADR-0006)', () => {
    expect(notificationAttempts('property-registry.unit.created.v1')).toBe(5);
    expect(notificationAttempts(BookingEvents.expired)).toBe(5);
  });
});
