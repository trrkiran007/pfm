// The scheduled job of online payments (I5 slice 4 fix pass, OQ-141, NFR-13). A tenant job with no transaction (M4): the
// scheduler enumerates the tenants from the directory (ps_system, the only cross-tenant read) and hands each child the tenant id;
// the sweep opens its own RLS transactions and asks the gateway outside any of them (ADR-0007). The slot id makes each slot run
// once across replicas. The service is built in the composition root; this file names its method, not its class.
import type { TenantIdJobDefinition } from '@propsquare/platform';

export const ONLINE_ORDER_SWEEP_JOB = 'receivables.online-order-sweep';

export interface OnlinePaymentJobsConfig {
  /** How often orders past their window are asked of the gateway, per tenant (env ONLINE_ORDER_SWEEP_INTERVAL_MS). */
  readonly sweepEveryMs: number;
}

export interface OnlinePaymentJobServices {
  sweepTenant(tenantId: string, requestId: string): Promise<unknown>;
}

export function onlinePaymentJobs(
  cfg: OnlinePaymentJobsConfig,
  services: OnlinePaymentJobServices,
): TenantIdJobDefinition[] {
  return [
    {
      kind: 'tenant',
      transaction: 'none',
      name: ONLINE_ORDER_SWEEP_JOB,
      everyMs: cfg.sweepEveryMs,
      run: async ({ tenantId, slot }) => {
        await services.sweepTenant(tenantId, `online-sweep:${slot.toISOString()}`);
      },
    },
  ];
}
