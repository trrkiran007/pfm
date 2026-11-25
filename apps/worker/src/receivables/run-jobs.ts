// The scheduled jobs of invoice runs and of the reconciliation (I4 slice 6, BIL-06, R-01). Each is a tenant job with no
// transaction (M4): the scheduler enumerates the tenants from the directory (ps_system, the only cross-tenant read) and hands
// each child the tenant id. The job opens no transaction of its own; its use cases open one per step with that tenant's RLS
// context, so a job never holds a connection while it waits for another (CLAUDE.md sections 5 and 9). The slot id makes each
// slot run once across replicas. The services are built in the composition root (m7), the only place that binds the actor-less
// system entry point of the receivables context; this file names their methods, not their classes.
import type { TenantIdJobDefinition } from '@propsquare/platform';

export const RECEIVABLES_RUN_JOB_NAMES = [
  'receivables.invoice-run-schedule',
  'receivables.invoice-run-sweep',
  'receivables.reconciliation',
] as const;

export interface ReceivablesRunJobsConfig {
  /** How often the slot of recurring runs is checked (BIL-06: a property is due once a day on its invoice day). */
  readonly scheduleEveryMs: number;
  /** How often runs stuck in posting are asked again (BIL-05). */
  readonly sweepEveryMs: number;
  /** A posting run not updated for this long is stuck (BIL-05). */
  readonly staleAfterMs: number;
  /** How often the reconciliation runs (R-01: nightly). */
  readonly reconcileEveryMs: number;
}

/** The services the run jobs call, each per tenant (the composition root builds them over the receivables deps). */
export interface ReceivablesRunServices {
  readonly scheduler: {
    runTenant(tenantId: string, requestId: string): Promise<unknown>;
    sweepStalePosting(tenantId: string, staleAfterMs: number, requestId: string): Promise<unknown>;
  };
  readonly reconciliation: {
    checkTenant(tenantId: string, requestId: string): Promise<unknown>;
  };
}

/** The tenant jobs of the receivables run scheduler and of the reconciliation, over the given services. */
export function receivablesRunJobs(
  cfg: ReceivablesRunJobsConfig,
  services: ReceivablesRunServices,
): TenantIdJobDefinition[] {
  const { scheduler, reconciliation } = services;
  return [
    {
      kind: 'tenant',
      transaction: 'none',
      name: 'receivables.invoice-run-schedule',
      everyMs: cfg.scheduleEveryMs,
      run: async ({ tenantId, slot }) => {
        await scheduler.runTenant(tenantId, `schedule:${slot.toISOString()}`);
      },
    },
    {
      kind: 'tenant',
      transaction: 'none',
      name: 'receivables.invoice-run-sweep',
      everyMs: cfg.sweepEveryMs,
      run: async ({ tenantId, slot }) => {
        await scheduler.sweepStalePosting(tenantId, cfg.staleAfterMs, `sweep:${slot.toISOString()}`);
      },
    },
    {
      kind: 'tenant',
      transaction: 'none',
      name: 'receivables.reconciliation',
      everyMs: cfg.reconcileEveryMs,
      run: async ({ tenantId, slot }) => {
        await reconciliation.checkTenant(tenantId, `reconcile:${slot.toISOString()}`);
      },
    },
  ];
}
