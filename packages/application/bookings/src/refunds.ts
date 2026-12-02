import type { EventOutbox } from '@propsquare/application-kernel';
import type { Booking } from '@propsquare/domain-bookings';
import { BookingEvents } from './events';
import type { BookingPaymentRow, BookingsMonitor } from './ports';

/** OQ-210 / NFR-13: a paid refund with no recorded payment decision to name its account (ids only). */
export const BOOKING_REFUND_WITHOUT_ACCOUNT_ALERT = 'booking_refund_without_account';

/** OQ-224: who a refund-due event names: the cancel initiator, staff for a rejection, or the system with its code. */
export interface RefundDueCause {
  readonly initiator: 'consumer' | 'staff' | 'property' | 'system';
  readonly systemReason?: 'not_decided_before_start';
}

/** BR-BKG-05 (additive on cancelled.v1): the refund split of a paid booking, digit-string paise; empty for a free one. */
export const refundSplitPayload = (b: Booking): Record<string, string> =>
  b.refundSplit
    ? {
        refundFeeMinor: b.refundSplit.feeMinor.toString(),
        refundTaxMinor: b.refundSplit.taxMinor.toString(),
        refundDepositMinor: b.refundSplit.depositMinor.toString(),
      }
    : {};

/** OQ-212 / OQ-213: the account the booking's money came from: its latest decision that placed it (confirmed or pending approval). */
export const placedAccountOf = (rows: readonly BookingPaymentRow[]): string | null =>
  [...rows].reverse().find((r) => r.outcome === 'confirmed' || r.outcome === 'pending_approval')?.accountId ?? null;

/**
 * BR-BKG-05 / OQ-209 / OQ-210 (ADR-0006): the only money trigger of a cancellation or rejection refund. Written in the
 * transaction that cancelled or rejected the paid booking, once per booking (the transition happens once), when its refund is
 * above 0: the fee, tax and deposit parts, the initiator and the account of the payment decision that placed the booking
 * (Receivables credits it, capped). A refund with no such decision is not announced and is alerted with ids only.
 */
export async function appendRefundDue(
  tx: {
    readonly payments: { ofBooking(bookingId: string): Promise<BookingPaymentRow[]> };
    readonly outbox: EventOutbox;
  },
  b: Booking,
  cause: RefundDueCause,
  monitor?: BookingsMonitor,
): Promise<boolean> {
  if (!b.charge || !b.refundSplit || b.refundMinor <= 0n) return false;
  const accountId = placedAccountOf(await tx.payments.ofBooking(b.id));
  if (accountId === null) {
    monitor?.alert(BOOKING_REFUND_WITHOUT_ACCOUNT_ALERT, {
      tenantId: b.tenantId,
      propertyId: b.propertyId,
      bookingId: b.id,
    });
    return false;
  }
  await tx.outbox.append({
    type: BookingEvents.refundDue,
    tenantId: b.tenantId,
    propertyId: b.propertyId,
    aggregateId: b.id,
    payload: {
      bookingId: b.id,
      amenityId: b.amenityId,
      memberId: b.memberId,
      unitId: b.unitId,
      accountId,
      status: b.status,
      initiator: cause.initiator,
      ...(cause.systemReason ? { systemReason: cause.systemReason } : {}),
      feeMinor: b.refundSplit.feeMinor.toString(),
      taxMinor: b.refundSplit.taxMinor.toString(),
      depositMinor: b.refundSplit.depositMinor.toString(),
      refundMinor: b.refundMinor.toString(),
    },
  });
  return true;
}
