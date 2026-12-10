// Composition of the bookings scheduled jobs run by the worker (ADR-0006, BKG-10, BKG-04): binds the application jobs to
// the bookings infrastructure. Each is a tenant job: the scheduler fans it out per active tenant, and the child runs
// inside that tenant's RLS transaction.
import { BookingScheduledJobs, type BookingsMonitor } from '@propsquare/application-bookings';
import { createTenancyQueries } from '@propsquare/application-tenancy';
import { PgBookingJobsUnitOfWork, TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { PgTenancyUnitOfWork } from '@propsquare/infrastructure-tenancy';
import {
  purgeExpiredIdempotencyKeys,
  UuidV7Generator,
  type Pool,
  type ScheduledJobDefinition,
  type TenantIdJobDefinition,
  type TenantJobDefinition,
  type Tx,
} from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';

export const REMINDER_DISPATCH_JOB = 'bookings.reminder-dispatch';
export const STALE_HOLD_SWEEP_JOB = 'bookings.stale-hold-sweep';
export const IDEMPOTENCY_PURGE_JOB = 'bookings.idempotency-purge';
/** I6 slice 5 (OQ-222): paid bookings still pending approval at their start are rejected with a full refund. */
export const PENDING_START_SWEEP_JOB = 'bookings.pending-start-sweep';
/** I6 slice 8 (OQ-220, BKG-12): with `bkg.deposit_release` off, the deposits of ended paid bookings are released in full. */
export const DEPOSIT_RELEASE_SWEEP_JOB = 'bookings.deposit-release-sweep';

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
  /**
   * I6 slice 8 (OQ-220, Q-12): the tenant's P1 flags (tenancy's published query). The deposit sweep runs only for a tenant whose
   * `bkg.deposit_release` is off; without a reader it does nothing (staff decide).
   */
  readonly flags?: { isEnabled(tenantId: string, key: 'bkg.deposit_release'): Promise<boolean> };
  /**
   * I6 slice 8 fix F9 (arch m4): the runtime pool (ps_app). The deposit sweep runs with no scheduler transaction: it reads the
   * flag first, then opens one tenant transaction per batch on this pool. Required with `flags`.
   */
  readonly pool?: Pool;
}

/**
 * I6 slice 8 (OQ-220, Q-12): the tenant's P1 flags as the deposit sweep reads them, through tenancy's published query (its own
 * transaction, never the job's: one context per transaction).
 */
export function tenantFlagReader(d: {
  pool: Pool;
  kek: Buffer;
  ids: IdGenerator;
  clock: Clock;
}): NonNullable<BookingJobsWorkerConfig['flags']> {
  const queries = createTenancyQueries(new PgTenancyUnitOfWork(d));
  return { isEnabled: async (tenantId, key) => (await queries.getFlags(tenantId))[key] === true };
}

/** The worker's bookings scheduled jobs: reminder dispatch (BKG-10), the stale-hold sweep (BKG-04) and the idempotency purge (m2). */
export function bookingsScheduledJobs(cfg: BookingJobsWorkerConfig): ScheduledJobDefinition[] {
  const ids = new UuidV7Generator();
  if (cfg.flags && !cfg.pool) throw new Error('the deposit sweep needs the runtime pool with the flag reader (F9)');
  /** F9: the deposit sweep of one tenant child, on its own transactions (one per batch) after the flag is read. */
  const depositSweepAt = (now: Date) => {
    const clock: Clock = { now: () => new Date(now.getTime()) };
    const uow = cfg.pool
      ? new PgBookingJobsUnitOfWork({ pool: cfg.pool, kek: cfg.kek, ids, clock })
      : { run: () => Promise.reject(new Error('the deposit sweep has no pool')) };
    return new BookingScheduledJobs({
      uow,
      clock,
      ids,
      batchSize: cfg.batchSize,
      monitor: cfg.monitor,
      flags: cfg.flags,
    });
  };
  /** The jobs of one tenant child, on the transaction the scheduler opened for it (ADR-0006). */
  const jobsAt = (now: Date, tx: Tx) => {
    const clock: Clock = { now: () => new Date(now.getTime()) };
    return new BookingScheduledJobs({
      uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: cfg.kek, ids, clock }),
      clock,
      ids,
      batchSize: cfg.batchSize,
      monitor: cfg.monitor,
      flags: cfg.flags,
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
  // I6 slice 8 (OQ-220) fix F8 / F9: on the stale-hold sweep's interval, with no scheduler transaction (the flag is read
  // before any transaction opens); one batch per transaction behind an (end, id) cursor; only while the tenant's
  // bkg.deposit_release is off (each ended paid booking's deposit released in full by the system, once).
  const depositSweep: TenantIdJobDefinition = {
    kind: 'tenant',
    transaction: 'none',
    name: DEPOSIT_RELEASE_SWEEP_JOB,
    everyMs: cfg.holdSweepEveryMs,
    run: async ({ tenantId, now }) => {
      await depositSweepAt(now).sweepDeposits(tenantId);
    },
  };
  return [...tenantJobs, depositSweep];
}
