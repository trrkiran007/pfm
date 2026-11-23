import {
  processScheduledJob,
  SystemTenantDirectory,
  withTenantTransaction,
  type ScheduleQueue,
  type Tx,
} from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RECEIVABLES_IDEMPOTENCY_PURGE_JOB, receivablesScheduledJobs } from '../src/receivables/jobs';
import { startWorkerDb, type WorkerDb } from './support/db';
import { seedTenant } from './support/bookings';

/**
 * I4 slice 1 (fix pass, major 2): receivables.idempotency_key is purged by a per-tenant worker job with the existing
 * retention (IDEMPOTENCY_RETENTION_HOURS, ADR-0007) and the existing purge batch size, on a simulated clock.
 */
let db: WorkerDb;
const HOUR = 3_600_000;
const kek = randomBytes(32);
const CONFIG = {
  kek,
  reminderEveryMs: 60_000,
  holdSweepEveryMs: 60_000,
  batchSize: 2,
  idempotencyRetentionMs: 24 * HOUR,
  idempotencyPurgeEveryMs: HOUR,
};

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

/** A receivables idempotency claim created at `createdAt` (test setup only; the runtime writes through the API). */
const claim = (tenant: string, createdAt: Date, key: string) =>
  db.superPool.query(
    `INSERT INTO receivables.idempotency_key (tenant_id, key, request_hash, status_code, response, created_at)
     VALUES ($1, $2, 'hash', 201, '{"id":"x"}'::jsonb, $3)`,
    [tenant, key, createdAt],
  );
const keysOf = async (tenant: string) =>
  (
    await db.superPool.query<{ key: string }>(
      'SELECT key FROM receivables.idempotency_key WHERE tenant_id = $1 ORDER BY key',
      [tenant],
    )
  ).rows.map((r) => r.key);

/** The job dependencies of one scheduler slot, bound to the tenant's RLS transaction as the scheduler does. */
function depsAt(now: Date) {
  return {
    definitions: receivablesScheduledJobs(CONFIG),
    clock: new FixedClock(now),
    queue: { add: async () => undefined } as ScheduleQueue,
    directory: new SystemTenantDirectory(db.systemPool),
    withTenant: (t: string, fn: (tx: Tx) => Promise<unknown>) => withTenantTransaction(db.appPool, { tenantId: t }, fn),
  };
}

describe('ADR-0007 receivables idempotency purge on a simulated clock', () => {
  it('ADR-0007: Given expired and live claims of tenant A and expired claims of tenant B, When the receivables purge runs in batches of two, Then A keeps its live claim, the retention boundary holds, and B is untouched', async () => {
    const now = new Date('2027-02-10T04:30:00Z');
    const tenantA = await seedTenant(db);
    const tenantB = await seedTenant(db);
    const expired = new Date(now.getTime() - 25 * HOUR);
    for (let i = 0; i < 5; i++) await claim(tenantA, expired, `a-expired-${i}`);
    await claim(tenantA, new Date(now.getTime() - HOUR), 'a-live');
    // Exactly at the 24 h retention the claim has expired (now - created_at >= retention).
    await claim(tenantA, new Date(now.getTime() - 24 * HOUR), 'a-at-boundary');
    await claim(tenantB, expired, 'b-expired-0');
    await claim(tenantB, expired, 'b-expired-1');

    await processScheduledJob(
      { name: RECEIVABLES_IDEMPOTENCY_PURGE_JOB, slot: now.toISOString(), tenantId: tenantA },
      depsAt(now),
    );
    expect(await keysOf(tenantA)).toEqual(['a-live']);
    expect(await keysOf(tenantB)).toEqual(['b-expired-0', 'b-expired-1']);
  });

  it('ADR-0007 @isolation NFR-08: Given expired claims of tenant B, When tenant A runs the purge, Then none of tenant B rows is read into or deleted by A', async () => {
    const now = new Date('2027-02-11T04:30:00Z');
    const tenantA = await seedTenant(db);
    const tenantB = await seedTenant(db);
    await claim(tenantB, new Date(now.getTime() - 48 * HOUR), 'iso-b-expired');
    await claim(tenantA, new Date(now.getTime() - 48 * HOUR), 'iso-a-expired');
    await processScheduledJob(
      { name: RECEIVABLES_IDEMPOTENCY_PURGE_JOB, slot: now.toISOString(), tenantId: tenantA },
      depsAt(now),
    );
    expect(await keysOf(tenantA)).toEqual([]);
    expect(await keysOf(tenantB)).toEqual(['iso-b-expired']);
  });
});
