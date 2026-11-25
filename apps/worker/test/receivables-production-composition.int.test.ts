import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { redisConnectionFromUrl, UuidV7Generator } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { receivablesWorkerDeps } from '../src/composition/receivables-deps';
import { receivablesRunServices } from '../src/composition/receivables-runs';
import { receivablesRunJobs, RECEIVABLES_RUN_JOB_NAMES } from '../src/receivables/run-jobs';
import { startWorkerScheduler, type WorkerScheduler } from '../src/scheduler/composition';
import { startWorkerDb, type WorkerDb } from './support/db';
import { seedProductionProperty, seedTenantRow } from './support/composition';

/**
 * M7 (I4 slice 6, BIL-06, NFR-08): the production composition of the worker, from the database up. The receivables deps are
 * built by the worker's composition root over the real tenancy, property-registry and residency published queries; the run
 * jobs are driven by the real scheduler on BullMQ (ps_system fan-out, ps_app per-tenant transactions). Nothing of the
 * receivables deps is faked. Two tenants, A and B, each with one property due on the invoice day in Asia/Kolkata.
 */
let db: WorkerDb;
let redis: StartedRedisContainer;
let scheduler: WorkerScheduler | undefined;

const ids = new UuidV7Generator();
/** 2026-12-01 00:30 in Asia/Kolkata is 2026-11-30 19:00 UTC: the invoice day of December is due. */
const KOLKATA_FIRST = new Date('2026-11-30T19:00:00Z');
const RUN_CONFIG = {
  scheduleEveryMs: 3_600_000,
  sweepEveryMs: 900_000,
  staleAfterMs: 1_800_000,
  reconcileEveryMs: 86_400_000,
};

const TENANT_A = ids.next();
const TENANT_B = ids.next();
const PROPERTY_A = ids.next();
const PROPERTY_B = ids.next();

const alerts: Array<{ name: string; attrs: Record<string, string | number> }> = [];
const sink = {
  alert(name: string, attrs: Record<string, string | number>) {
    alerts.push({ name, attrs });
  },
};

const runsOf = async (propertyId: string) =>
  (
    await db.superPool.query<{ id: string; tenant_id: string; period_start: string }>(
      `SELECT id, tenant_id, period_start::text FROM receivables.invoice_run WHERE property_id = $1`,
      [propertyId],
    )
  ).rows;

const findingsOf = async (tenantId: string) =>
  Number(
    (
      await db.superPool.query(`SELECT count(*) FROM receivables.reconciliation_finding WHERE tenant_id = $1`, [
        tenantId,
      ])
    ).rows[0]?.count,
  );

/** Polls until the predicate holds, for the BullMQ jobs the tick enqueued (each child runs on its own worker turn). */
async function until(predicate: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeAll(async () => {
  db = await startWorkerDb();
  redis = await new RedisContainer('redis:7-alpine').start();
  await seedTenantRow(db, TENANT_A);
  await seedTenantRow(db, TENANT_B);
  await seedProductionProperty(db, {
    tenantId: TENANT_A,
    propertyId: PROPERTY_A,
    timezone: 'Asia/Kolkata',
    invoiceDay: 1,
    unitCount: 2,
  });
  await seedProductionProperty(db, {
    tenantId: TENANT_B,
    propertyId: PROPERTY_B,
    timezone: 'Asia/Kolkata',
    invoiceDay: 1,
    unitCount: 2,
  });
}, 300_000);

afterAll(async () => {
  await scheduler?.stop();
  await redis?.stop();
  await db?.stop();
});

describe('BIL-06 and NFR-08 production composition (M7)', () => {
  it('NFR-08 (@isolation): Given tenant A is due and tenant B is due, When the job of tenant A runs alone, Then only A has a run and B is untouched', async () => {
    const clock = new FixedClock(KOLKATA_FIRST);
    const deps = receivablesWorkerDeps({
      pool: db.appPool,
      kek: Buffer.alloc(32, 7),
      ids: new UuidV7Generator(),
      clock,
    });
    const services = receivablesRunServices(deps, sink);
    const [schedule] = receivablesRunJobs(RUN_CONFIG, services);
    expect(schedule?.name).toBe(RECEIVABLES_RUN_JOB_NAMES[0]);
    await schedule!.run!({ tenantId: TENANT_A, now: KOLKATA_FIRST, slot: KOLKATA_FIRST });
    const aRuns = await runsOf(PROPERTY_A);
    expect(aRuns).toHaveLength(1);
    expect(aRuns[0]).toMatchObject({ tenant_id: TENANT_A, period_start: '2026-12-01' });
    expect(await runsOf(PROPERTY_B)).toHaveLength(0);
  });

  it('BIL-06 (@isolation) NFR-08: Given the real scheduler ticks, When the slot fans out, Then each property gets one run from its own tenant, a second tick creates none, and a clean reconciliation writes no finding', async () => {
    const clock = new FixedClock(KOLKATA_FIRST);
    const deps = receivablesWorkerDeps({
      pool: db.appPool,
      kek: Buffer.alloc(32, 7),
      ids: new UuidV7Generator(),
      clock,
    });
    const definitions = receivablesRunJobs(RUN_CONFIG, receivablesRunServices(deps, sink));
    scheduler = startWorkerScheduler({
      connection: redisConnectionFromUrl(redis.getConnectionUrl()),
      appPool: db.appPool,
      systemPool: db.systemPool,
      clock,
      ids: new UuidV7Generator(),
      alerts: sink,
      definitions,
      tickMs: 3_600_000,
      onTickError: (error) => {
        throw error;
      },
    });
    await scheduler.tick();
    // A has its run already (the isolated call above): the slot must not add a second one (BR-MNY-05 idempotency).
    await until(async () => (await runsOf(PROPERTY_B)).length === 1, 'the run of tenant B');
    expect(await runsOf(PROPERTY_A)).toHaveLength(1);
    const bRuns = await runsOf(PROPERTY_B);
    expect(bRuns[0]).toMatchObject({ tenant_id: TENANT_B, period_start: '2026-12-01' });

    const jobIdsBefore = await scheduler.tick();
    expect(jobIdsBefore.length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(await runsOf(PROPERTY_A)).toHaveLength(1);
    expect(await runsOf(PROPERTY_B)).toHaveLength(1);

    // The nightly reconciliation of each tenant, run by the composition, finds nothing in a clean ledger (R-01).
    const [, , reconcile] = definitions;
    expect(reconcile?.name).toBe('receivables.reconciliation');
    await reconcile!.run!({ tenantId: TENANT_A, now: KOLKATA_FIRST, slot: KOLKATA_FIRST });
    await reconcile!.run!({ tenantId: TENANT_B, now: KOLKATA_FIRST, slot: KOLKATA_FIRST });
    expect(await findingsOf(TENANT_A)).toBe(0);
    expect(await findingsOf(TENANT_B)).toBe(0);
    // A clean scenario raises no alert at all: no refused run and no reconciliation mismatch or number-series gap (NFR-13).
    expect(alerts).toEqual([]);
  }, 180_000);
});
