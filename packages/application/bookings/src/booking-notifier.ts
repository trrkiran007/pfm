import type { NotificationData, NotificationRecipient } from '@propsquare/application-kernel';
import type { BookingState } from '@propsquare/domain-bookings';
import { BookingEvents } from './events';
import type { BookingsUnitOfWork } from './ports';

/** Consumer name recorded in the bookings inbox (ADR-0006). Stable: it is part of the dedupe key. */
export const BOOKING_NOTIFIER_CONSUMER = 'bookings.booking-notifier';

export interface BookingNotifierDeps {
  readonly uow: BookingsUnitOfWork;
}

/** The consumer's view of one relayed bookings event, already parsed by the worker (contracts payload schemas). */
export interface BookingEventInput {
  readonly eventId: string;
  readonly eventType: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: {
    readonly bookingId: string;
    readonly amenityId: string;
    readonly memberId: string;
    readonly startsAt: string;
    readonly endsAt: string;
    /** Absent on reminder-due, whose rule fixes the status. */
    readonly status?: BookingState;
    readonly cancelInitiator?: 'consumer' | 'staff' | 'property' | null;
    /** OQ-222 (I6 slice 5): a system rejection's code; absent for a staff rejection. */
    readonly systemReason?: string;
    readonly refundMinor?: string;
    readonly offsetHours?: number;
  };
}

/** The notification each event produces: the status the booking must still have, and the template key. */
const RULES: Readonly<
  Record<string, { readonly status: BookingState; readonly template: (p: BookingEventInput['payload']) => string }>
> = {
  [BookingEvents.confirmed]: { status: 'confirmed', template: () => 'booking.confirmed' },
  [BookingEvents.pendingApproval]: { status: 'pending_approval', template: () => 'booking.pending_approval' },
  [BookingEvents.approved]: { status: 'confirmed', template: () => 'booking.approved' },
  // OQ-222 (I6 slice 5): a paid booking the system rejected at its start has its own notice (full refund as credit).
  [BookingEvents.rejected]: {
    status: 'rejected',
    template: (p) =>
      p.systemReason === 'not_decided_before_start' ? 'booking.rejected.not_decided_before_start' : 'booking.rejected',
  },
  [BookingEvents.cancelled]: {
    status: 'cancelled',
    template: (p) => (p.cancelInitiator === 'property' ? 'booking.cancelled.property' : 'booking.cancelled'),
  },
  [BookingEvents.reminderDue]: { status: 'confirmed', template: () => 'booking.reminder' },
};

export type BookingNotifyOutcome = 'sent' | 'duplicate' | 'skipped';

/**
 * Turns bookings events into member notifications (BKG-10; channels and templates proper arrive in I7). Idempotent on
 * the bookings inbox: a redelivered event is recorded once. Events can be duplicated or reordered, so the consumer
 * re-reads the booking in its tenant and sends only when the booking still has the status the event announced (a
 * confirmation that a later cancellation overtook is skipped). Recipients are ids; the adapter resolves contacts.
 */
export class BookingNotifier {
  readonly consumer = BOOKING_NOTIFIER_CONSUMER;

  constructor(private readonly d: BookingNotifierDeps) {}

  /** Event types this consumer subscribes to. */
  static get eventTypes(): readonly string[] {
    return Object.keys(RULES);
  }

  async handle(input: BookingEventInput): Promise<BookingNotifyOutcome> {
    const rule = RULES[input.eventType];
    if (!rule) return 'skipped';
    if (input.propertyId === null) throw new Error(`bookings event ${input.eventId} has no property`);
    const propertyId = input.propertyId;
    return this.d.uow.run({ tenantId: input.tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(this.consumer, input.eventId)) return 'duplicate';
      // The rule fixes the status the event announces; a reminder carries none in its payload (it is always confirmed).
      const current = await tx.bookings.get(input.payload.bookingId);
      const stillCurrent =
        current !== null && current.status === rule.status && current.memberId === input.payload.memberId;
      if (!stillCurrent) {
        await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
        return 'skipped';
      }
      const recipient: NotificationRecipient = { memberId: input.payload.memberId };
      // I7 slice 3 (OQ-342): requested through the unit of work, with the inbox row, in one transaction.
      await tx.notifications.request({
        tenantId: input.tenantId,
        propertyId,
        recipient,
        templateKey: rule.template(input.payload),
        data: dataOf(input.payload),
        idempotencyKey: input.eventId,
      });
      await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
      return 'sent';
    });
  }
}

/** Template data: identifiers, instants, counts and codes only (CLAUDE.md section 10). */
function dataOf(p: BookingEventInput['payload']): NotificationData {
  return {
    bookingId: p.bookingId,
    amenityId: p.amenityId,
    startsAt: p.startsAt,
    endsAt: p.endsAt,
    cancelInitiator: p.cancelInitiator ?? null,
    refundMinor: p.refundMinor ?? null,
    offsetHours: p.offsetHours ?? null,
  };
}
