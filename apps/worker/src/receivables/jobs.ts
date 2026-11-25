// Scheduled jobs of the receivables context run by the worker (I4 slice 1, ADR-0007). Each is a tenant job: the
// scheduler fans it out per active tenant and the child runs inside that tenant's RLS transaction.
import {
  purgeExpiredIdempotencyKeys,
  type ScheduledJobDefinition,
  type TenantJobDefinition,
} from '@propsquare/platform';

export const RECEIVABLES_IDEMPOTENCY_PURGE_JOB = 'receivables.idempotency-purge';

export interface ReceivablesJobsWorkerConfig {
  /** Rows per claim (env BOOKINGS_JOB_BATCH_SIZE, shared with the other purges). */
  readonly batchSize: number;
  /** How long an Idempotency-Key stays claimed (env IDEMPOTENCY_RETENTION_HOURS, ADR-0007). */
  readonly idempotencyRetentionMs: number;
  /** How often the idempotency purge runs per tenant (env IDEMPOTENCY_PURGE_INTERVAL_MS). */
  readonly idempotencyPurgeEveryMs: number;
}

/** The receivables scheduled jobs: the idempotency purge of receivables.idempotency_key. */
export function receivablesScheduledJobs(cfg: ReceivablesJobsWorkerConfig): ScheduledJobDefinition[] {
  // Typed as the tenant kind: the no-transaction kind (M4) is a different member of the union.
  const jobs: TenantJobDefinition[] = [
    {
      kind: 'tenant',
      name: RECEIVABLES_IDEMPOTENCY_PURGE_JOB,
      everyMs: cfg.idempotencyPurgeEveryMs,
      // The same expiry rule as the other contexts: a claim is expired once now - created_at >= retention.
      run: async ({ now, tx }) => {
        const deleted = await purgeExpiredIdempotencyKeys(tx.client, {
          schema: 'receivables',
          cutoff: new Date(now.getTime() - cfg.idempotencyRetentionMs),
          batchSize: cfg.batchSize,
        });
        return deleted === cfg.batchSize;
      },
    },
  ];
  return jobs;
}
