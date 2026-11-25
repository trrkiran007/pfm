import {
  createPool,
  processScheduledJob,
  UuidV7Generator,
  withTenantTransaction,
  type Pool,
} from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { receivablesRunJobs } from '../src/receivables/run-jobs';
import { startWorkerDb, type WorkerDb } from './support/db';
import { fakeParties, flat, receivablesDepsFor, seedBilling, type FakeProperty } from './support/receivables';

import { receivablesRunServices } from '../src/composition/receivables-runs';
import type { ReceivablesRunJobsConfig } from '../src/receivables/run-jobs';

/** The run jobs over the services the composition root builds from the deps (m7). */
const runJobs = (
  cfg: ReceivablesRunJobsConfig,
  deps: Parameters<typeof receivablesRunServices>[0],
  alerts: { alert: (n: string, a: Record<string, string | number>) => void },
) => receivablesRunJobs(cfg, receivablesRunServices(deps, alerts));

/**
 * I4 slice 6 (M4, CLAUDE.md section 9): the receivables run jobs are processed on a pool smaller than the number of jobs
 * running at once. A tenant job that holds its tenant transaction while its use cases take a second connection would
 * starve such a pool; the run jobs are tenant-id jobs, which hold no connection of their own. Real PostgreSQL.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const TYPE = ids.next();
const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('M4 pool pressure: the run jobs complete on a pool below the job concurrency', () => {
  it('M4: Given three tenants with a due property each and a pool of two connections, When their run jobs are processed at once, Then all complete and each tenant has its run', async () => {
    const clock = new FixedClock(KOLKATA_FIRST);
    const tenants = [0, 1, 2].map(() => ({ id: ids.next(), property: ids.next(), units: [ids.next(), ids.next()] }));
    const properties: FakeProperty[] = [];
    for (const t of tenants) {
      properties.push({
        tenantId: t.id,
        propertyId: t.property,
        timezone: 'Asia/Kolkata',
        units: t.units.map((u) => flat(u, ids.next(), TYPE)),
      });
      await seedBilling(db, {
        tenantId: t.id,
        propertyId: t.property,
        invoiceDay: 1,
        runMode: 'wait_for_approval',
        units: t.units,
      });
    }
    const small: Pool = createPool({ connectionString: db.appUrl, max: 2, applicationName: 'propsquare-worker-m4' });
    try {
      const deps = receivablesDepsFor({ ...db, appPool: small } as WorkerDb, clock, fakeParties(properties));
      const jobs = runJobs(
        { scheduleEveryMs: 86_400_000, sweepEveryMs: 3_600_000, staleAfterMs: 3_600_000, reconcileEveryMs: 86_400_000 },
        deps,
        { alert: () => undefined },
      );
      const schedule = jobs.find((j) => j.name === 'receivables.invoice-run-schedule')!;
      const slot = clock.now().toISOString();
      const procDeps = {
        definitions: jobs,
        clock,
        queue: { add: async () => undefined },
        directory: { activeTenantIds: async () => tenants.map((t) => t.id) },
        withTenant: <T>(tenantId: string, fn: (tx: never) => Promise<T>) =>
          withTenantTransaction(small, { tenantId }, fn as never),
      };
      const all = Promise.all(
        tenants.map((t) => processScheduledJob({ name: schedule.name, slot, tenantId: t.id }, procDeps)),
      );
      let timer: NodeJS.Timeout | undefined;
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the run jobs did not complete: the pool is starved')), 15_000);
      });
      await Promise.race([all, stalled]).finally(() => clearTimeout(timer));
      for (const t of tenants) {
        const runs = await db.superPool.query(
          `SELECT count(*)::int AS n FROM receivables.invoice_run WHERE property_id = $1`,
          [t.property],
        );
        expect(runs.rows[0].n).toBe(1);
      }
    } finally {
      void small.end().catch(() => undefined);
    }
  }, 60_000);
});
