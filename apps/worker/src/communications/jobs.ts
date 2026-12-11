import type { PreferenceBackfill } from '@propsquare/application-communications';
import type { ScheduledJobDefinition, TenantIdJobDefinition } from '@propsquare/platform';

/** R15 (OQ-360): the scheduled job name of the one-shot preference backfill. */
export const PREFERENCE_BACKFILL_JOB = 'communications.preferences-backfill';

/** Once a day: the first slot after a deploy runs it; once a tenant is marked done, a later slot reads nothing for it. */
const BACKFILL_EVERY_MS = 24 * 3_600_000;

export interface CommunicationsJobsConfig {
  readonly backfill: Pick<PreferenceBackfill, 'run'>;
}

/**
 * R15 (OQ-360, owner ruling 2026-12-11): the preference backfill of members created before I7 slice 2, run before slice 3
 * dispatches. A tenant job with no scheduler transaction (I4 slice 6 M4): the parent enumerates the active tenants on ps_system
 * and fans out one child per tenant (the only cross-tenant step); the child pages that tenant's members through Residency's
 * published query and seeds each in its own transaction with the tenant's RLS context. Idempotent: per-member inbox rows under a
 * deterministic event id (the member id) and the tenant's completion marker. A failure throws, so the queue retries and
 * dead-letters the child (ADR-0006).
 */
export function communicationsScheduledJobs(cfg: CommunicationsJobsConfig): ScheduledJobDefinition[] {
  const backfill: TenantIdJobDefinition = {
    kind: 'tenant',
    transaction: 'none',
    name: PREFERENCE_BACKFILL_JOB,
    everyMs: BACKFILL_EVERY_MS,
    run: async ({ tenantId }) => {
      await cfg.backfill.run(tenantId);
    },
  };
  return [backfill];
}
