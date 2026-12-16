import { describe, expect, it } from 'vitest';
import {
  ANNOUNCEMENT_JOB,
  ANNOUNCEMENT_UPLOAD_PURGE_JOB,
  backfillJobIdOf,
  DUES_REMINDER_JOB,
  PREFERENCE_BACKFILL_JOB,
  communicationsScheduledJobs,
} from './jobs';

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

/**
 * I7 slice 7 (COM-04, OQ-335, ADR-0006): the scheduled announcements are a tenant job without a scheduler transaction, every 5
 * minutes, appended last: the parent enumerates the active tenants on ps_system and fans out; the child fires that tenant's due
 * announcements (catch-up included) and resumes a stopped fan-out, each property under its own RLS scope.
 */
describe('COM-04 the scheduled announcement job', () => {
  it('COM-04: one tenant job, no transaction, every 5 minutes, appended last; each child runs its own tenant; a failure throws; absent when not bound', async () => {
    const calls: string[] = [];
    let fail = false;
    const jobs = communicationsScheduledJobs({
      backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) },
      reminders: { runTenant: async () => ({ properties: 0, runs: 0, occurrences: 0 }) },
      announcements: {
        runTenant: async (tenantId: string) => {
          calls.push(tenantId);
          if (fail) throw new Error('tenancy unavailable');
          // A15 (R47): the tenant run also counts the system cancels.
          return { properties: 1, fired: 1, resumed: 0, cancelled: 0 };
        },
      },
    });
    const job = jobs.at(-1);
    expect([job?.name, job?.kind, job && 'transaction' in job ? job.transaction : undefined, job?.everyMs]).toEqual([
      ANNOUNCEMENT_JOB,
      'tenant',
      'none',
      5 * 60_000,
    ]);
    expect(ANNOUNCEMENT_JOB).toBe('communications.announcements');
    expect(jobs.at(-2)?.name).toBe(DUES_REMINDER_JOB);
    if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('shape');
    const now = new Date('2027-01-31T04:30:00Z');
    await job.run({ tenantId: '0195f3a0-0000-7000-8000-000000000001', now, slot: now });
    expect(calls).toEqual(['0195f3a0-0000-7000-8000-000000000001']);
    fail = true;
    await expect(job.run({ tenantId: '0195f3a0-0000-7000-8000-000000000002', now, slot: now })).rejects.toThrow(
      /tenancy unavailable/,
    );
    expect(
      communicationsScheduledJobs({ backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) } }).some(
        (j) => j.name === ANNOUNCEMENT_JOB,
      ),
    ).toBe(false);
  });
});

/**
 * I7 slice 7 fix pass (owner ruling R50 M1, OQ-422): the purge of announcement uploads never confirmed within 24 hours is a tenant
 * job without a scheduler transaction, every hour, appended after the announcement job: the child expires that tenant's old
 * upload requests property by property (its RLS scope) and removes their objects.
 */
describe('R50 M1 / OQ-422 the announcement upload purge job', () => {
  it('OQ-422: one tenant job, no transaction, every hour, appended last; each child runs its own tenant; a failure throws; absent when not bound', async () => {
    const calls: string[] = [];
    let fail = false;
    const jobs = communicationsScheduledJobs({
      backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) },
      announcements: { runTenant: async () => ({ properties: 0, fired: 0, resumed: 0, cancelled: 0 }) },
      announcementUploads: {
        runTenant: async (tenantId: string) => {
          calls.push(tenantId);
          if (fail) throw new Error('storage unavailable');
          return { properties: 1, expired: 0 };
        },
      },
    });
    const job = jobs.at(-1);
    expect([job?.name, job?.kind, job && 'transaction' in job ? job.transaction : undefined, job?.everyMs]).toEqual([
      ANNOUNCEMENT_UPLOAD_PURGE_JOB,
      'tenant',
      'none',
      3_600_000,
    ]);
    expect(ANNOUNCEMENT_UPLOAD_PURGE_JOB).toBe('communications.announcement-upload-purge');
    expect(jobs.at(-2)?.name).toBe(ANNOUNCEMENT_JOB);
    if (!job || job.kind !== 'tenant' || job.transaction !== 'none') throw new Error('shape');
    const now = new Date('2027-01-31T04:30:00Z');
    await job.run({ tenantId: '0195f3a0-0000-7000-8000-000000000001', now, slot: now });
    expect(calls).toEqual(['0195f3a0-0000-7000-8000-000000000001']);
    fail = true;
    await expect(job.run({ tenantId: '0195f3a0-0000-7000-8000-000000000002', now, slot: now })).rejects.toThrow(
      /storage unavailable/,
    );
    expect(
      communicationsScheduledJobs({ backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) } }).some(
        (j) => j.name === ANNOUNCEMENT_UPLOAD_PURGE_JOB,
      ),
    ).toBe(false);
  });
});
