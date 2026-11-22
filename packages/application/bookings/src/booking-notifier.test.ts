import { describe, expect, it } from 'vitest';
import type { NotificationPort, NotificationRequest } from '@propsquare/application-kernel';
import { BookingNotifier, type BookingNotifierDeps } from './booking-notifier';
import type { BookingInbox, BookingsTx, BookingsUnitOfWork } from './ports';
import type { Booking } from '@propsquare/domain-bookings';

const T = '0195f3a0-0000-7000-8000-0000000000aa';
const P = '0195f3a0-0000-7000-8000-0000000000bb';
const BOOKING = '0195f3a0-0000-7000-8000-0000000000c1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000ee';
const AMENITY = '0195f3a0-0000-7000-8000-0000000000cc';
const EVENT = '0195f3a0-0000-7000-8000-0000000000e1';
const START = '2026-11-23T04:30:00.000Z';
const END = '2026-11-23T05:30:00.000Z';

/** Fake channel: records every request (ids and template data only). */
class RecordingPort implements NotificationPort {
  sent: NotificationRequest[] = [];
  async send(request: NotificationRequest) {
    this.sent.push(request);
    return { status: 'sent' as const, deliveryId: `d${this.sent.length}` };
  }
}

/** Fake tenant-scoped store: bookings and inbox rows are visible only under their own tenant. */
function harness(bookingStatus: Booking['status'] | null, tenantOfBooking = T) {
  const inbox = new Set<string>();
  const booking =
    bookingStatus === null
      ? null
      : ({
          id: BOOKING,
          tenantId: tenantOfBooking,
          propertyId: P,
          memberId: MEMBER,
          status: bookingStatus,
        } as unknown as Booking);
  const inboxPort: BookingInbox = {
    seen: async (c, e) => inbox.has(`${c}|${e}`),
    record: async (c, e) => void inbox.add(`${c}|${e}`),
  };
  const tx = {
    inbox: inboxPort,
    bookings: { get: async (id: string) => (booking && booking.id === id && booking.tenantId === T ? booking : null) },
  } as unknown as BookingsTx;
  const uow = {
    run: async (scope: { tenantId: string }, fn: (t: BookingsTx) => Promise<unknown>) => {
      if (scope.tenantId !== T) throw new Error('scope');
      return fn(tx);
    },
    storedIdempotency: async () => null,
  } as unknown as BookingsUnitOfWork;
  const notifications = new RecordingPort();
  const deps: BookingNotifierDeps = { uow, notifications };
  return { notifier: new BookingNotifier(deps), notifications, inbox };
}

const event = (type: string, status: string, extra: Record<string, unknown> = {}) => ({
  eventId: EVENT,
  eventType: type,
  tenantId: T,
  propertyId: P,
  payload: {
    bookingId: BOOKING,
    amenityId: AMENITY,
    memberId: MEMBER,
    unitId: null,
    startsAt: START,
    endsAt: END,
    headCount: 1,
    status,
    createdByKind: 'consumer',
    ...extra,
  } as never,
});

describe('BKG-10 booking notifier (BR-COM-02 dedupe, ADR-0006 inbox)', () => {
  it('BKG-10: Given a confirmed booking, When the confirmed event arrives, Then the member is notified once with ids only', async () => {
    const h = harness('confirmed');
    const outcome = await h.notifier.handle(event('bookings.booking.confirmed.v1', 'confirmed'));
    expect(outcome).toBe('sent');
    expect(h.notifications.sent).toHaveLength(1);
    const req = h.notifications.sent[0]!;
    expect(req.recipient).toEqual({ memberId: MEMBER });
    expect(req.templateKey).toBe('booking.confirmed');
    expect(req.idempotencyKey).toBe(EVENT);
    expect(JSON.stringify(req)).not.toMatch(/@|\+91/);
  });

  it('BKG-10: Given a duplicate delivery of the same event, When it is handled again, Then no second notification is sent', async () => {
    const h = harness('confirmed');
    await h.notifier.handle(event('bookings.booking.confirmed.v1', 'confirmed'));
    expect(await h.notifier.handle(event('bookings.booking.confirmed.v1', 'confirmed'))).toBe('duplicate');
    expect(h.notifications.sent).toHaveLength(1);
  });

  it('BKG-10: Given a confirmed event that arrives after a cancellation, When the current state is cancelled, Then the stale notification is skipped', async () => {
    const h = harness('cancelled');
    expect(await h.notifier.handle(event('bookings.booking.confirmed.v1', 'confirmed'))).toBe('skipped');
    expect(h.notifications.sent).toHaveLength(0);
    expect(h.inbox.size).toBe(1);
  });

  it('BKG-10: Given a booking of another tenant, When the event names it, Then nothing is sent to that member', async () => {
    const h = harness('confirmed', '0195f3a0-0000-7000-8000-0000000000ab');
    expect(await h.notifier.handle(event('bookings.booking.reminder-due.v1', 'confirmed', { offsetHours: 24 }))).toBe(
      'skipped',
    );
    expect(h.notifications.sent).toHaveLength(0);
  });

  it('BKG-08: Given a property closure cancellation, When the cancelled event arrives, Then the maintenance template is used', async () => {
    const h = harness('cancelled');
    await h.notifier.handle(
      event('bookings.booking.cancelled.v1', 'cancelled', { cancelInitiator: 'property', refundMinor: '5000' }),
    );
    expect(h.notifications.sent[0]!.templateKey).toBe('booking.cancelled.property');
    expect(h.notifications.sent[0]!.data.refundMinor).toBe('5000');
  });

  it('BKG-10: Given a reminder-due event for a confirmed booking, When it is handled, Then the reminder template carries the offset', async () => {
    const h = harness('confirmed');
    await h.notifier.handle(event('bookings.booking.reminder-due.v1', 'confirmed', { offsetHours: 2 }));
    expect(h.notifications.sent[0]).toMatchObject({ templateKey: 'booking.reminder', data: { offsetHours: 2 } });
  });

  it('BKG-07: Given an event type with no notification rule, When it is handled, Then nothing is sent', async () => {
    const h = harness('confirmed');
    expect(await h.notifier.handle(event('bookings.booking.created.v1', 'confirmed'))).toBe('skipped');
    expect(h.notifications.sent).toHaveLength(0);
  });
});
