import type { Permission } from '@propsquare/shared-kernel';
import type { BookingEventInput } from './booking-notifier';
import { BookingEvents } from './events';
import type { BookingsUnitOfWork } from './ports';

/** ADR-0006: the inbox consumer of the bookings staff notices (I7 slice 5; stable: part of the dedupe key). */
export const BOOKING_STAFF_NOTIFIER_CONSUMER = 'bookings.staff-notifier';
/** OQ-332: the staff a booking notice reaches: everyone who may decide or change bookings in the property. */
export const BOOKING_STAFF_PERMISSION: Permission = 'booking:update';

export type BookingStaffNotifyOutcome = 'sent' | 'duplicate' | 'skipped';

/** `bookings.booking.payment-reversed.v1` as the worker parsed it (OQ-261). */
export interface BookingPaymentReversedInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: { readonly bookingId: string; readonly paymentId: string };
}

/**
 * I7 slice 5 (COM-02, OQ-261, OQ-332): the bookings staff notices. A booking awaiting approval (`pending-approval.v1`) tells the
 * staff holding `booking:update` in the property, while it still waits; a payment of a booking reversed (`payment-reversed.v1`,
 * OQ-261) tells the same staff. The audience is a permission (Communications expands it through identity's published query),
 * never a role name. Its own inbox consumer, so the member's notices of BookingNotifier are unchanged. Ids and instants only.
 */
export class BookingStaffNotifier {
  readonly consumer = BOOKING_STAFF_NOTIFIER_CONSUMER;

  constructor(private readonly d: { readonly uow: BookingsUnitOfWork }) {}

  static get eventTypes(): readonly string[] {
    return [BookingEvents.pendingApproval, BookingEvents.paymentReversed];
  }

  handlePendingApproval(input: BookingEventInput): Promise<BookingStaffNotifyOutcome> {
    const p = input.payload;
    return this.once(input, async (tx) => {
      const current = await tx.bookings.get(p.bookingId);
      if (!current || current.status !== 'pending_approval') return null;
      return {
        templateKey: 'staff.booking.approval_needed',
        data: { bookingId: p.bookingId, memberId: current.memberId, startsAt: p.startsAt, endsAt: p.endsAt },
      };
    });
  }

  handlePaymentReversed(input: BookingPaymentReversedInput): Promise<BookingStaffNotifyOutcome> {
    const p = input.payload;
    return this.once(input, async (tx) => {
      const booking = await tx.bookings.get(p.bookingId);
      if (!booking) return null;
      return {
        templateKey: 'staff.booking.payment_reversed',
        data: { bookingId: p.bookingId, paymentId: p.paymentId, memberId: booking.memberId },
      };
    });
  }

  private once(
    input: { readonly eventId: string; readonly tenantId: string; readonly propertyId: string | null },
    decide: (
      tx: Parameters<Parameters<BookingsUnitOfWork['run']>[1]>[0],
    ) => Promise<{ templateKey: string; data: Readonly<Record<string, string>> } | null>,
  ): Promise<BookingStaffNotifyOutcome> {
    if (input.propertyId === null) throw new Error(`bookings event ${input.eventId} has no property`);
    const propertyId = input.propertyId;
    return this.d.uow.run({ tenantId: input.tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(this.consumer, input.eventId)) return 'duplicate';
      const notice = await decide(tx);
      if (notice)
        await tx.notifications.request({
          tenantId: input.tenantId,
          propertyId,
          recipient: { staffPermission: BOOKING_STAFF_PERMISSION },
          templateKey: notice.templateKey,
          data: notice.data,
          idempotencyKey: input.eventId,
        });
      await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
      return notice ? 'sent' : 'skipped';
    });
  }
}
