import { systemRequest, type AuditEntry } from '@propsquare/application-kernel';
import { expireStaleHold, reminderDisposition, type Booking } from '@propsquare/domain-bookings';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { BookingEvents } from './events';
import { lifecyclePayload } from './lifecycle-service';
import type { BookingJobsUnitOfWork } from './ports';

export interface BookingJobsDeps {
  readonly uow: BookingJobsUnitOfWork;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Rows per claim. Bounded so one tick never holds a long transaction (NFR-02). */
  readonly batchSize: number;
}

export interface ReminderDispatchOutcome {
  /** Reminder-due events emitted. */
  readonly sent: number;
  /** Reminders voided because their booking is no longer confirmed. */
  readonly voided: number;
}

/**
 * Scheduled work of the bookings context run once per tenant per slot by the worker (ADR-0006):
 * - BKG-10 reminder dispatch: a due, unsent reminder of a confirmed booking is marked sent and its reminder-due event
 *   is written in the same transaction; a reminder whose booking is no longer confirmed is voided, never sent.
 * - BKG-04 stale-hold sweep: a held booking whose hold lapsed moves to `expired` with an audit record and an event.
 * Both are idempotent: a second run finds nothing due (sent or voided rows and expired holds are not claimed again).
 */
export class BookingScheduledJobs {
  constructor(private readonly d: BookingJobsDeps) {}

  async dispatchReminders(tenantId: string): Promise<ReminderDispatchOutcome> {
    const now = this.d.clock.now();
    return this.d.uow.run(tenantId, async (tx) => {
      const due = await tx.reminders.claimDue(now, this.d.batchSize);
      let sent = 0;
      let voided = 0;
      for (const r of due) {
        const disposition = reminderDisposition({ dueAt: r.dueAt, sentAt: null, cancelledAt: null }, r.bookingStatus, now);
        if (disposition === 'send') {
          await tx.reminders.markSent(r.id, now);
          await tx.outbox.append({
            type: BookingEvents.reminderDue,
            tenantId: r.tenantId,
            propertyId: r.propertyId,
            aggregateId: r.bookingId,
            payload: {
              bookingId: r.bookingId,
              amenityId: r.amenityId,
              memberId: r.memberId,
              startsAt: r.startsAt.toISOString(),
              endsAt: r.endsAt.toISOString(),
              offsetHours: r.offsetHours,
            },
          });
          sent += 1;
        } else if (disposition === 'void') {
          await tx.reminders.void(r.id, now);
          voided += 1;
        }
      }
      return { sent, voided };
    });
  }

  async sweepStaleHolds(tenantId: string): Promise<{ readonly expired: number }> {
    const now = this.d.clock.now();
    return this.d.uow.run(tenantId, async (tx) => {
      const lapsed = await tx.holds.claimLapsed(now, this.d.batchSize);
      let expired = 0;
      for (const b of lapsed) {
        const moved = expireStaleHold(b, now, b.version);
        if (!moved.ok) continue;
        const next = moved.value;
        if (!(await tx.holds.update(next, b.version, now))) continue;
        await tx.audit.record(expiredAudit(this.d.ids, b, next));
        await tx.outbox.append({
          type: BookingEvents.expired,
          tenantId: next.tenantId,
          propertyId: next.propertyId,
          aggregateId: next.id,
          payload: lifecyclePayload(next),
        });
        expired += 1;
      }
      return { expired };
    });
  }
}

/** Audit of a system transition (no actor): the request id is generated per write, the rows are the before and after. */
function expiredAudit(ids: IdGenerator, b: Booking, next: Booking): AuditEntry {
  return {
    action: 'bookings.booking.expired',
    entityType: 'booking',
    entityId: next.id,
    tenantId: next.tenantId,
    propertyId: next.propertyId,
    actorUserId: null,
    actorKind: 'system',
    meta: systemRequest(ids.next()),
    before: { status: b.status },
    after: { status: next.status },
  };
}
