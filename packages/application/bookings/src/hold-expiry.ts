import { systemRequest, type AuditEntry, type AuditRecorder, type EventOutbox } from '@propsquare/application-kernel';
import type { Booking } from '@propsquare/domain-bookings';
import type { IdGenerator } from '@propsquare/shared-kernel';
import { BookingEvents } from './events';
import { lifecyclePayload } from './lifecycle-service';

/**
 * BKG-04 / m5: a lapsed hold moved to `expired` is audited and announced the same way whichever path moved it: the
 * stale-hold sweep, or the insert transaction that expires the amenity's lapsed holds before a new booking. The
 * caller passes the booking as stored after the transition; the before status of a lapsed hold is always `held`.
 */
export function holdExpiryAudit(ids: IdGenerator, next: Booking): AuditEntry {
  return {
    action: 'bookings.booking.expired',
    entityType: 'booking',
    entityId: next.id,
    tenantId: next.tenantId,
    propertyId: next.propertyId,
    actorUserId: null,
    actorKind: 'system',
    meta: systemRequest(ids.next()),
    before: { status: 'held' },
    after: { status: next.status },
  };
}

/** Writes the audit record and `bookings.booking.expired.v1` of one expired hold, in the caller's transaction. */
export async function recordHoldExpiry(
  tx: { readonly audit: AuditRecorder; readonly outbox: EventOutbox },
  ids: IdGenerator,
  next: Booking,
): Promise<void> {
  await tx.audit.record(holdExpiryAudit(ids, next));
  await tx.outbox.append({
    type: BookingEvents.expired,
    tenantId: next.tenantId,
    propertyId: next.propertyId,
    aggregateId: next.id,
    payload: lifecyclePayload(next),
  });
}
