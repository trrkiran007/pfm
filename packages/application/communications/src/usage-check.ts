import { reachedLimit, usageMonth } from '@propsquare/domain-communications';
import { CommunicationsEvents } from './events';
import type { CommunicationsSettingsDeps } from './settings-ports';

/** The `YYYY-MM` before `month`. */
export function previousUsageMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 1
    ? `${String(y - 1).padStart(4, '0')}-12`
    : `${String(y).padStart(4, '0')}-${String(m - 1).padStart(2, '0')}`;
}

/**
 * R20 / OQ-365 (BR-COM-06): the daily, idempotent check of one tenant. Without the lock (R17), two concurrent sends can both read
 * a total just below the limit, so the alert would wait for the next send; at month end there may be none. For the current and
 * the previous Asia/Kolkata month, a total at or above the plan's limit with no alert yet stores the month's marker through the
 * same once-guard (`INSERT ... ON CONFLICT DO NOTHING`), writes `communications.usage.plan-limit-reached.v1` in that transaction,
 * and raises the ops alert after it commits. A plan without a limit is never alerted.
 */
export class UsageAlertCheck {
  constructor(private readonly d: Pick<CommunicationsSettingsDeps, 'uow' | 'ids' | 'clock' | 'plans' | 'monitor'>) {}

  async run(tenantId: string): Promise<{ readonly alerted: readonly string[] }> {
    const limit = await this.d.plans.monthlyNotificationLimit(tenantId);
    if (limit === null) return { alerted: [] };
    const now = this.d.clock.now();
    const current = usageMonth(now);
    const alerted: string[] = [];
    for (const month of [previousUsageMonth(current), current]) {
      const alertId = this.d.ids.next();
      const stored = await this.d.uow.run({ tenantId, propertyId: null, userId: null }, async (tx) => {
        const total = [...(await tx.usage.counts(month)).values()].reduce((a, b) => a + b, 0);
        if (!reachedLimit(total, limit)) return false;
        if (await tx.usage.alert(month)) return false;
        const inserted = await tx.usage.insertAlert({
          id: alertId,
          usageMonth: month,
          limit,
          totalAtAlert: total,
          alertedAt: now,
        });
        if (!inserted) return false;
        await tx.outbox.append({
          type: CommunicationsEvents.PlanLimitReached,
          tenantId,
          propertyId: null,
          aggregateId: alertId,
          payload: { usageMonth: month, limitCount: limit, totalCount: total },
        });
        return true;
      });
      if (stored) {
        alerted.push(month);
        this.d.monitor.alert('notification_plan_limit_reached', { tenantId, usageMonth: month });
      }
    }
    return { alerted };
  }
}
