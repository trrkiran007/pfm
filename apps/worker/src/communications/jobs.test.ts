import { describe, expect, it } from 'vitest';
import { backfillJobIdOf, DUES_REMINDER_JOB, PREFERENCE_BACKFILL_JOB, communicationsScheduledJobs } from './jobs';

/**
 * R15 (OQ-360): the one-shot preference backfill is a tenant job without a scheduler transaction: the scheduler enumerates the
 * active tenants on ps_system and fans out one child per tenant; the child seeds that tenant only, each member in its own RLS
 * transaction. A completed tenant reads nothing on a later slot (its completion marker).
 */
describe('R15 / OQ-360 communicationsScheduledJobs', () => {
  it('R15 / OQ-360: one tenant job, no scheduler transaction, run once a day; each child backfills its own tenant', async () => {
    const calls: string[] = [];
    const jobs = communicationsScheduledJobs({
      backfill: {
        run: async (tenantId: string) => {
          calls.push(tenantId);
          return { alreadyDone: false, seeded: 1, pages: 1 };
        },
      },
    });
    expect(jobs.map((j) => [j.name, j.kind, 'transaction' in j ? j.transaction : undefined, j.everyMs])).toEqual([
      [PREFERENCE_BACKFILL_JOB, 'tenant', 'none', 24 * 3_600_000],
    ]);
    expect(PREFERENCE_BACKFILL_JOB).toBe('communications.preferences-backfill');
    const job = jobs[0];
    if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('shape');
    const now = new Date('2026-12-11T05:00:00Z');
    await job.run({ tenantId: '0195f3a0-0000-7000-8000-000000000001', now, slot: now });
    expect(calls).toEqual(['0195f3a0-0000-7000-8000-000000000001']);
  });

  it('ADR-0006: a failed backfill throws so the scheduler retries and dead-letters the child', async () => {
    const [job] = communicationsScheduledJobs({
      backfill: {
        run: async () => {
          throw new Error('preference backfill failed for a member: VERSION_CONFLICT');
        },
      },
    });
    if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('shape');
    const now = new Date('2026-12-11T05:00:00Z');
    await expect(job.run({ tenantId: '0195f3a0-0000-7000-8000-000000000001', now, slot: now })).rejects.toThrow(
      /VERSION_CONFLICT/,
    );
  });
});

describe('R25 M4 the backfill job a deferred intake asks for', () => {
  it('R25 M4: one job id per tenant, so concurrent intakes enqueue one backfill (BullMQ refuses a single colon: `#` as jobIdOf)', () => {
    const t = '0193a1c2-7b4e-7c1d-9f00-00000000000a';
    expect(backfillJobIdOf(t)).toBe(`communications.preferences-backfill#${t}`);
    expect(backfillJobIdOf(t)).toBe(backfillJobIdOf(t));
    expect(backfillJobIdOf(t)).not.toContain(':');
  });
});

/**
 * I7 slice 6 (COM-03, ADR-0006, NFR-08): the dues reminder job. A tenant job with no scheduler transaction, every 5 minutes: the
 * parent enumerates the active tenants on ps_system and fans out one child per tenant; the child runs the scheduler of that tenant
 * only (its properties under their own RLS scope). Appended last when the composition binds it.
 */
describe('COM-03 the dues reminder job', () => {
  it('COM-03: one tenant job, no transaction, every 5 minutes, appended last; each child runs its own tenant; a failure throws', async () => {
    const calls: string[] = [];
    let fail = false;
    const jobs = communicationsScheduledJobs({
      backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) },
      reminders: {
        runTenant: async (tenantId: string) => {
          calls.push(tenantId);
          if (fail) throw new Error('receivables unavailable');
          return { properties: 1, runs: 1, occurrences: 2 };
        },
      },
    });
    const job = jobs.at(-1);
    expect([job?.name, job?.kind, job && 'transaction' in job ? job.transaction : undefined, job?.everyMs]).toEqual([
      DUES_REMINDER_JOB,
      'tenant',
      'none',
      5 * 60_000,
    ]);
    expect(DUES_REMINDER_JOB).toBe('communications.dues-reminders');
    if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('shape');
    const now = new Date('2027-01-31T04:30:00Z');
    await job.run({ tenantId: '0195f3a0-0000-7000-8000-000000000001', now, slot: now });
    expect(calls).toEqual(['0195f3a0-0000-7000-8000-000000000001']);
    fail = true;
    await expect(job.run({ tenantId: '0195f3a0-0000-7000-8000-000000000002', now, slot: now })).rejects.toThrow(
      /receivables unavailable/,
    );
    expect(
      communicationsScheduledJobs({ backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) } }).some(
        (j) => j.name === DUES_REMINDER_JOB,
      ),
    ).toBe(false);
  });
});
