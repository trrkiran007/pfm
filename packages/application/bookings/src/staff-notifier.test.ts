import type { NotificationRequest } from '@propsquare/application-kernel';
import { describe, expect, it } from 'vitest';
import { BookingEvents } from './events';
import type { BookingsUnitOfWork } from './ports';
import { BOOKING_STAFF_NOTIFIER_CONSUMER, BOOKING_STAFF_PERMISSION, BookingStaffNotifier } from './staff-notifier';

/**
 * I7 slice 5 (COM-02, OQ-261, OQ-332): the staff notices of Bookings. A booking that waits for approval tells the staff holding
 * `booking:update` in its property; a reversed payment of a confirmed booking (OQ-261) tells the same staff. Recipients are a
 * permission audience (identity expands it at intake, never a role name); requests leave through the unit of work with the inbox
 * row (OQ-342). Ids and instants only.
 */
const ID = (n: number) => `0195f3a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const TENANT = ID(1);
const PROPERTY = ID(2);
const BOOKING = ID(3);
const MEMBER = ID(4);
const PAYMENT = ID(5);
const START = '2026-12-20T04:30:00.000Z';
const END = '2026-12-20T05:30:00.000Z';

function world(status: string | null = 'pending_approval') {
  const sent: NotificationRequest[] = [];
  const inbox = new Set<string>();
  const uow = {
    run: async (_scope: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        notifications: { request: async (r: NotificationRequest) => void sent.push(r) },
        inbox: {
          seen: async (c: string, id: string) => inbox.has(`${c}|${id}`),
          record: async (c: string, id: string) => void inbox.add(`${c}|${id}`),
        },
        bookings: {
          get: async () =>
            status === null
              ? null
              : { id: BOOKING, status, memberId: MEMBER, startsAt: new Date(START), endsAt: new Date(END) },
        },
      }),
  } as unknown as BookingsUnitOfWork;
  return { n: new BookingStaffNotifier({ uow }), sent, inbox };
}
const pending = (eventId = 'ev-1') => ({
  eventId,
  eventType: BookingEvents.pendingApproval,
  tenantId: TENANT,
  propertyId: PROPERTY,
  payload: { bookingId: BOOKING, amenityId: ID(9), memberId: MEMBER, startsAt: START, endsAt: END },
});

describe('COM-02 / OQ-332 bookings staff notices', () => {
  it('OQ-332: the staff notifier is its own consumer of pending-approval and payment-reversed', () => {
    expect(BOOKING_STAFF_NOTIFIER_CONSUMER).toBe('bookings.staff-notifier');
    expect([...BookingStaffNotifier.eventTypes].sort()).toEqual(
      [BookingEvents.pendingApproval, BookingEvents.paymentReversed].sort(),
    );
  });

  it('OQ-332: a booking awaiting approval tells the staff holding booking:update, naming the member by id', async () => {
    const w = world();
    expect(await w.n.handlePendingApproval(pending())).toBe('sent');
    expect(w.sent).toEqual([
      {
        tenantId: TENANT,
        propertyId: PROPERTY,
        recipient: { staffPermission: BOOKING_STAFF_PERMISSION },
        templateKey: 'staff.booking.approval_needed',
        data: { bookingId: BOOKING, memberId: MEMBER, startsAt: START, endsAt: END },
        idempotencyKey: 'ev-1',
      },
    ]);
    expect(BOOKING_STAFF_PERMISSION).toBe('booking:update');
  });

  it('OQ-332: a request decided meanwhile (no longer pending) tells nobody; recorded once', async () => {
    const w = world('confirmed');
    expect(await w.n.handlePendingApproval(pending())).toBe('skipped');
    expect(w.sent).toEqual([]);
    expect(w.inbox.size).toBe(1);
  });

  it('OQ-261: a reversed payment of a booking tells the booking staff, with the booking, payment and member ids', async () => {
    const w = world('confirmed');
    const out = await w.n.handlePaymentReversed({
      eventId: 'ev-r',
      tenantId: TENANT,
      propertyId: PROPERTY,
      payload: { bookingId: BOOKING, paymentId: PAYMENT },
    });
    expect(out).toBe('sent');
    expect(w.sent).toEqual([
      expect.objectContaining({
        recipient: { staffPermission: 'booking:update' },
        templateKey: 'staff.booking.payment_reversed',
        data: { bookingId: BOOKING, paymentId: PAYMENT, memberId: MEMBER },
        idempotencyKey: 'ev-r',
      }),
    ]);
  });

  it('ADR-0006: a repeated delivery requests nothing more; an unknown booking tells nobody', async () => {
    const w = world();
    await w.n.handlePendingApproval(pending('ev-2'));
    expect(await w.n.handlePendingApproval(pending('ev-2'))).toBe('duplicate');
    expect(w.sent).toHaveLength(1);
    const none = world(null);
    expect(
      await none.n.handlePaymentReversed({
        eventId: 'ev-x',
        tenantId: TENANT,
        propertyId: PROPERTY,
        payload: { bookingId: BOOKING, paymentId: PAYMENT },
      }),
    ).toBe('skipped');
    expect(none.sent).toEqual([]);
  });
});
