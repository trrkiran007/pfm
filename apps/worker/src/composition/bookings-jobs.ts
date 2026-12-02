// Composition of the bookings scheduled jobs run by the worker (ADR-0006, BKG-10, BKG-04): binds the application jobs to
// the bookings infrastructure. Each is a tenant job: the scheduler fans it out per active tenant, and the child runs
// inside that tenant's RLS transaction.
import { BookingScheduledJobs, type BookingsMonitor } from '@propsquare/application-bookings';
import { TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import {
  purgeExpiredIdempotencyKeys,
  UuidV7Generator,
  type ScheduledJobDefinition,
  type TenantJobDefinition,
  type Tx,
} from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';

export const REMINDER_DISPATCH_JOB = 'bookings.reminder-dispatch';
export const STALE_HOLD_SWEEP_JOB = 'bookings.stale-hold-sweep';
export const IDEMPOTENCY_PURGE_JOB = 'bookings.idempotency-purge';
/** I6 slice 5 (OQ-222): paid bookings still pending approval at their start are rejected with a full refund. */
export const PENDING_START_SWEEP_JOB = 'bookings.pending-start-sweep';

export interface BookingJobsWorkerConfig {
  /** Audit key-encryption key (ADR-0014); the bookings audit rows are written like the API's. */
  readonly kek: Buffer;
  /** How often the reminder dispatcher runs per tenant (env BOOKINGS_REMINDER_INTERVAL_MS). */
  readonly reminderEveryMs: number;
  /** How often the stale-hold sweep runs per tenant (env BOOKINGS_HOLD_SWEEP_INTERVAL_MS). */
  readonly holdSweepEveryMs: number;
  /** Rows per claim (env BOOKINGS_JOB_BATCH_SIZE). */
  readonly batchSize: number;
  /** I6 slice 5 fix F7 (NFR-13): the alerts of the jobs (a refund no decision names an account for), ids only. */
  readonly monitor?: BookingsMonitor;
  /** How long an Idempotency-Key stays claimed (env IDEMPOTENCY_RETENTION_HOURS, ADR-0007). */
  readonly idempotencyRetentionMs: number;
  /** How often the idempotency purge runs per tenant (env IDEMPOTENCY_PURGE_INTERVAL_MS). */
  readonly idempotencyPurgeEveryMs: number;
}

/** The worker's bookings scheduled jobs: reminder dispatch (BKG-10), the stale-hold sweep (BKG-04) and the idempotency purge (m2). */
export function bookingsScheduledJobs(cfg: BookingJobsWorkerConfig): ScheduledJobDefinition[] {
  const ids = new UuidV7Generator();
  /** The jobs of one tenant child, on the transaction the scheduler opened for it (ADR-0006). */
  const jobsAt = (now: Date, tx: Tx) => {
    const clock: Clock = { now: () => new Date(now.getTime()) };
    return new BookingScheduledJobs({
      uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: cfg.kek, ids, clock }),
      clock,
      ids,
      batchSize: cfg.batchSize,
      monitor: cfg.monitor,
    });
  };
  // The tenant jobs of this context are typed as the tenant kind (the no-transaction kind of M4 is a different member).
  const tenantJobs: TenantJobDefinition[] = [
    {
      kind: 'tenant',
      name: REMINDER_DISPATCH_JOB,
      everyMs: cfg.reminderEveryMs,
      // m17: each batch is its own transaction; `more` asks the scheduler for the next one.
      run: async ({ tenantId, tx, now }) => (await jobsAt(now, tx).dispatchReminderBatch(tenantId)).more,
    },
    {
      kind: 'tenant',
      name: STALE_HOLD_SWEEP_JOB,
      everyMs: cfg.holdSweepEveryMs,
      run: async ({ tenantId, tx, now }) => (await jobsAt(now, tx).sweepStaleHoldBatch(tenantId)).more,
    },
    {
      kind: 'tenant',
      // I6 slice 5 (OQ-222): on the stale-hold sweep's interval (env BOOKINGS_HOLD_SWEEP_INTERVAL_MS), one batch per transaction.
      name: PENDING_START_SWEEP_JOB,
      everyMs: cfg.holdSweepEveryMs,
      run: async ({ tenantId, tx, now }) => (await jobsAt(now, tx).rejectUndecidedAtStartBatch(tenantId)).more,
    },
    {
      kind: 'tenant',
      name: IDEMPOTENCY_PURGE_JOB,
      everyMs: cfg.idempotencyPurgeEveryMs,
      // m2: expired claims of this tenant's bookings schema, one batch per transaction (m17). The cutoff is the ledger's
      // expiry rule: a claim is expired once now - created_at >= retention.
      run: async ({ now, tx }) => {
        const deleted = await purgeExpiredIdempotencyKeys(tx.client, {
          schema: 'bookings',
          cutoff: new Date(now.getTime() - cfg.idempotencyRetentionMs),
          batchSize: cfg.batchSize,
        });
        return deleted === cfg.batchSize;
      },
    },
  ];
  return tenantJobs;
}
