import { systemRequest } from '@propsquare/application-kernel';
import {
  DEFAULT_DEPOSIT_DECISION_ALERT_DAYS,
  depositDecisionOverdue,
  expireStaleHold,
  rejectUndecidedAtStart,
  reminderDisposition,
} from '@propsquare/domain-bookings';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { BookingEvents, lifecyclePayload } from './events';
import { appendRefundDue } from './refunds';
import { recordHoldExpiry } from './hold-expiry';
import { BOOKING_DEPOSIT_UNDECIDED_ALERT, releaseEndedDepositsIn } from './deposit-release';
import type { BookingJobTx, BookingJobsUnitOfWork, BookingsMonitor, DepositSweepCursor } from './ports';

/** F8: transactions of one deposit sweep tick per tenant (the scheduler's m17 cap, DEFAULT_MAX_BATCHES). */
export const DEFAULT_SWEEP_MAX_BATCHES = 20;

export interface BookingJobsDeps {
  readonly uow: BookingJobsUnitOfWork;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Rows per claim. Bounded so one tick never holds a long transaction (NFR-02). */
  readonly batchSize: number;
  /** I6 slice 5 fix F7 (NFR-13): alerts of the sweep (a refund no decision names an account for), ids only. */
  readonly monitor?: BookingsMonitor | undefined;
  /**
   * I6 slice 8 (OQ-220): the tenant's `bkg.deposit_release` flag. The deposit sweep runs only where it is wired and the flag is
   * off (with the flag on, staff decide).
   */
  readonly flags?: { isEnabled(tenantId: string, key: 'bkg.deposit_release'): Promise<boolean> } | undefined;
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

  /** One reminder batch in the caller's transaction (see dispatchReminderBatch). */
  async dispatchReminders(tenantId: string): Promise<ReminderDispatchOutcome> {
    return (await this.dispatchReminderBatch(tenantId)).outcome;
  }

  /**
   * One reminder batch. `more` is true when the batch was full and made progress, so the caller may run another batch
   * in a new transaction (m17). A batch that makes no progress never asks for more.
   */
  async dispatchReminderBatch(tenantId: string): Promise<BatchResult<ReminderDispatchOutcome>> {
    const now = this.d.clock.now();
    return this.d.uow.run(tenantId, async (tx) => {
      const due = await tx.reminders.claimDue(now, this.d.batchSize);
      let sent = 0;
      let voided = 0;
      for (const r of due) {
        const disposition = reminderDisposition(
          { dueAt: r.dueAt, sentAt: null, cancelledAt: null },
          r.bookingStatus,
          now,
        );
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
      const progress = sent + voided;
      return { outcome: { sent, voided }, more: due.length === this.d.batchSize && progress > 0 };
    });
  }

  async sweepStaleHolds(tenantId: string): Promise<{ readonly expired: number }> {
    return (await this.sweepStaleHoldBatch(tenantId)).outcome;
  }

  /** One stale-hold batch; `more` follows the rule of dispatchReminderBatch (m17). */
  async sweepStaleHoldBatch(tenantId: string): Promise<BatchResult<{ readonly expired: number }>> {
    const now = this.d.clock.now();
    return this.d.uow.run(tenantId, async (tx) => {
      const lapsed = await tx.holds.claimLapsed(now, this.d.batchSize);
      let expired = 0;
      for (const b of lapsed) {
        const moved = expireStaleHold(b, now, b.version);
        if (!moved.ok) continue;
        const next = moved.value;
        if (!(await tx.holds.update(next, b.version, now))) continue;
        await recordHoldExpiry(tx, this.d.ids, next);
        expired += 1;
      }
      return { outcome: { expired }, more: lapsed.length === this.d.batchSize && expired > 0 };
    });
  }

  /** OQ-222 (I6 slice 5): one batch of the pending-at-start sweep in its own tenant transaction (see rejectUndecidedAtStartIn). */
  async rejectUndecidedAtStartBatch(tenantId: string): Promise<BatchResult<{ readonly rejected: number }>> {
    const now = this.d.clock.now();
    return this.d.uow.run(tenantId, (tx) =>
      rejectUndecidedAtStartIn(tx, this.d.ids, now, this.d.batchSize, this.d.monitor),
    );
  }

  /**
   * OQ-220 (I6 slice 8): one batch of the flag-off deposit sweep in a tenant transaction (see releaseEndedDepositsIn), from the
   * start of the queue. With `bkg.deposit_release` on (staff decide), or no flag reader wired, nothing is released. The flag is
   * read before the unit of work runs; the worker runs the sweep through sweepDeposits, which reads it once per tick.
   */
  async releaseEndedDepositBatch(tenantId: string): Promise<BatchResult<{ readonly released: number }>> {
    const flags = this.d.flags;
    if (!flags || (await flags.isEnabled(tenantId, 'bkg.deposit_release')))
      return { outcome: { released: 0 }, more: false };
    const now = this.d.clock.now();
    const r = await this.d.uow.run(tenantId, (tx) =>
      releaseEndedDepositsIn(tx, this.d.ids, now, this.d.batchSize, this.d.monitor),
    );
    return { outcome: r.outcome, more: r.more };
  }

  /**
   * OQ-220 (I6 slice 8 fix F8 / F9, arch m3 / m4): one tick of the deposit sweep for a tenant. The flag is read once, before any
   * transaction opens (the worker runs this job with no scheduler transaction, so no second pooled connection is taken while a
   * transaction is held). Flag off: batches of `batchSize`, each in its own tenant transaction, each claiming past the (end, id)
   * of the previous batch, so rows skipped for want of an account never starve the deposits behind them; at most `maxBatches`
   * per tick (the rest waits for the next tick, which starts from the oldest again). Flag on, or no reader wired: nothing is
   * released.
   */
  async sweepDeposits(
    tenantId: string,
    opts: { readonly maxBatches?: number } = {},
  ): Promise<{ readonly released: number; readonly batches: number; readonly undecidedAlerted: number }> {
    const flags = this.d.flags;
    if (!flags) return { released: 0, batches: 0, undecidedAlerted: 0 };
    const now = this.d.clock.now();
    const cap = opts.maxBatches ?? DEFAULT_SWEEP_MAX_BATCHES;
    // OQ-300 (F2): with the flag on staff decide; the tick only alerts deposits undecided too long, never releases.
    if (await flags.isEnabled(tenantId, 'bkg.deposit_release')) return this.alertUndecidedDeposits(tenantId, now, cap);
    let released = 0;
    let batches = 0;
    let after: DepositSweepCursor | undefined;
    while (batches < cap) {
      const cursor = after;
      const r = await this.d.uow.run(tenantId, (tx) =>
        releaseEndedDepositsIn(tx, this.d.ids, now, this.d.batchSize, this.d.monitor, cursor),
      );
      batches += 1;
      released += r.outcome.released;
      if (!r.more || r.next === null) break;
      after = r.next;
    }
    return { released, batches, undecidedAlerted: 0 };
  }

  /**
   * OQ-300 (owner ruling R35, fix F2): with `bkg.deposit_release` on, deposits undecided longer than their property's N days after
   * the end (depositDecisionOverdue) are marked once and alerted: one `bookings_deposit_undecided` per property per batch with the
   * count of newly marked deposits, and the metric counted once per deposit (ids and counts only). Nothing is released.
   */
  private async alertUndecidedDeposits(
    tenantId: string,
    now: Date,
    cap: number,
  ): Promise<{ readonly released: 0; readonly batches: number; readonly undecidedAlerted: number }> {
    let batches = 0;
    let undecidedAlerted = 0;
    while (batches < cap) {
      const r = await this.d.uow.run(tenantId, async (tx) => {
        const sweep = tx.depositSweep;
        if (!sweep) throw new Error('the bookings job transaction has no deposit sweep');
        const rows = await sweep.undecidedPastDue(now, DEFAULT_DEPOSIT_DECISION_ALERT_DAYS, this.d.batchSize);
        const overdue = rows.filter((x) => depositDecisionOverdue(x.endsAt, now, x.alertDays));
        const marked = new Set(overdue.length > 0 ? await sweep.markUndecidedAlerted(overdue, now) : []);
        return { full: rows.length === this.d.batchSize, fresh: overdue.filter((x) => marked.has(x.bookingId)) };
      });
      batches += 1;
      const byProperty = new Map<string, number>();
      for (const x of r.fresh) {
        byProperty.set(x.propertyId, (byProperty.get(x.propertyId) ?? 0) + 1);
        this.d.monitor?.count(BOOKING_DEPOSIT_UNDECIDED_ALERT, { tenantId, propertyId: x.propertyId });
      }
      for (const [propertyId, count] of byProperty)
        this.d.monitor?.alert(BOOKING_DEPOSIT_UNDECIDED_ALERT, { tenantId, propertyId, count: String(count) });
      undecidedAlerted += r.fresh.length;
      if (!r.full || r.fresh.length === 0) break;
    }
    return { released: 0, batches, undecidedAlerted };
  }
}

/**
 * OQ-222 / BKG-07 (I6 slice 5): one batch of the pending-at-start sweep. A paid booking still pending approval at its start (the
 * injected clock) is rejected by the system with the code `not_decided_before_start`, no initiator (OQ-224) and a full refund;
 * its audit row, `bookings.booking.rejected.v1` (with `systemReason`) and `bookings.booking.refund-due.v1` (initiator system)
 * commit with it. Free pending bookings are never claimed (I3 behaviour). Idempotent: a rejected booking is not claimed again.
 */
export async function rejectUndecidedAtStartIn(
  tx: BookingJobTx,
  ids: IdGenerator,
  now: Date,
  limit: number,
  monitor?: BookingsMonitor,
): Promise<BatchResult<{ readonly rejected: number }>> {
  const pending = tx.pendingStarts;
  const payments = tx.payments;
  if (!pending || !payments) throw new Error('the bookings job transaction has no pending-start sweep');
  const due = await pending.claimStarted(now, limit);
  let rejected = 0;
  for (const b of due) {
    const moved = rejectUndecidedAtStart(b, now);
    if (!moved.ok) continue;
    const next = moved.value;
    if (!(await pending.update(next, b.version, now))) continue;
    await tx.audit.record({
      action: 'bookings.booking.rejected',
      entityType: 'booking',
      entityId: next.id,
      tenantId: next.tenantId,
      propertyId: next.propertyId,
      actorUserId: null,
      actorKind: 'system',
      meta: systemRequest(ids.next()),
      before: { status: b.status },
      after: { status: next.status, reasonCode: next.decisionReason, refundMinor: next.refundMinor.toString() },
    });
    await tx.outbox.append({
      type: BookingEvents.rejected,
      tenantId: next.tenantId,
      propertyId: next.propertyId,
      aggregateId: next.id,
      payload: { ...lifecyclePayload(next), systemReason: 'not_decided_before_start' },
    });
    await appendRefundDue(
      { payments, outbox: tx.outbox },
      next,
      { initiator: 'system', systemReason: 'not_decided_before_start', previousStatus: b.status },
      monitor,
    );
    rejected += 1;
  }
  return { outcome: { rejected }, more: due.length === limit && rejected > 0 };
}

/** A batch result: the outcome, and whether another batch in a new transaction may find due work (m17). */
export interface BatchResult<T> {
  readonly outcome: T;
  readonly more: boolean;
}
