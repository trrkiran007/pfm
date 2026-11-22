// Composition of the bookings scheduled jobs run by the worker (ADR-0006, BKG-10, BKG-04): binds the application jobs to
// the bookings infrastructure. Each is a tenant job: the scheduler fans it out per active tenant, and the child runs
// inside that tenant's RLS transaction.
import { BookingScheduledJobs } from '@propsquare/application-bookings';
import { TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { UuidV7Generator, type ScheduledJobDefinition, type Tx } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';

export const REMINDER_DISPATCH_JOB = 'bookings.reminder-dispatch';
export const STALE_HOLD_SWEEP_JOB = 'bookings.stale-hold-sweep';

export interface BookingJobsWorkerConfig {
  /** Audit key-encryption key (ADR-0014); the bookings audit rows are written like the API's. */
  readonly kek: Buffer;
  /** How often the reminder dispatcher runs per tenant (env BOOKINGS_REMINDER_INTERVAL_MS). */
  readonly reminderEveryMs: number;
  /** How often the stale-hold sweep runs per tenant (env BOOKINGS_HOLD_SWEEP_INTERVAL_MS). */
  readonly holdSweepEveryMs: number;
  /** Rows per claim (env BOOKINGS_JOB_BATCH_SIZE). */
  readonly batchSize: number;
}

/** The worker's bookings scheduled jobs: reminder dispatch (BKG-10) and the stale-hold sweep (BKG-04). */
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
    });
  };
  return [
    {
      kind: 'tenant',
      name: REMINDER_DISPATCH_JOB,
      everyMs: cfg.reminderEveryMs,
      run: async ({ tenantId, tx, now }) => {
        await jobsAt(now, tx).dispatchReminders(tenantId);
      },
    },
    {
      kind: 'tenant',
      name: STALE_HOLD_SWEEP_JOB,
      everyMs: cfg.holdSweepEveryMs,
      run: async ({ tenantId, tx, now }) => {
        await jobsAt(now, tx).sweepStaleHolds(tenantId);
      },
    },
  ];
}
