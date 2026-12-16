import { describe, expect, it } from 'vitest';
import { DELIVERY_SWEEP_JOB, PREFERENCE_BACKFILL_JOB, USAGE_CHECK_JOB, communicationsScheduledJobs } from './jobs';

/**
 * I7 slice 3 (BR-COM-04, BR-COM-06, ADR-0018, R20 / OQ-365): the delivery sweep (a queued message whose event was lost, or
 * whose retry is due, is dispatched) runs every minute per tenant; the usage check (current and previous month, idempotent) runs
 * daily per tenant. Both are tenant jobs without a scheduler transaction; a failure throws so the scheduler retries and
 * dead-letters the child.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const now = new Date('2026-12-11T05:00:00Z');

function jobsWith(log: string[], fail = false) {
  return communicationsScheduledJobs({
    backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) },
    delivery: {
      sweepEveryMs: 60_000,
      sweep: {
        sweep: async (tenantId: string) => {
          if (fail) throw new Error('sweep failed');
          log.push(`sweep:${tenantId}`);
          return { dispatched: 0 };
        },
      },
      usage: {
        run: async (tenantId: string) => {
          log.push(`usage:${tenantId}`);
          return { alerted: [] };
        },
      },
    },
  });
}

describe('I7 slice 3 delivery jobs', () => {
  it('BR-COM-04 / R20: the sweep runs every minute and the usage check daily, both per tenant, after the backfill job', async () => {
    const log: string[] = [];
    const jobs = jobsWith(log);
    expect(jobs.map((j) => [j.name, j.kind, 'transaction' in j ? j.transaction : undefined, j.everyMs])).toEqual([
      [PREFERENCE_BACKFILL_JOB, 'tenant', 'none', 24 * 3_600_000],
      [DELIVERY_SWEEP_JOB, 'tenant', 'none', 60_000],
      [USAGE_CHECK_JOB, 'tenant', 'none', 24 * 3_600_000],
    ]);
    expect([DELIVERY_SWEEP_JOB, USAGE_CHECK_JOB]).toEqual([
      'communications.delivery-sweep',
      'communications.usage-check',
    ]);
    for (const job of jobs.slice(1)) {
      if (job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('shape');
      await job.run({ tenantId: TENANT, now, slot: now });
    }
    expect(log).toEqual([`sweep:${TENANT}`, `usage:${TENANT}`]);
  });

  it('ADR-0006: a failed sweep throws so the scheduler retries and dead-letters the child', async () => {
    const job = jobsWith([], true)[1];
    if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('shape');
    await expect(job.run({ tenantId: TENANT, now, slot: now })).rejects.toThrow('sweep failed');
  });
});
