import { AppErrorCodes, UseCaseAbort, type IdempotencyClaim } from '@propsquare/application-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenantTransaction, type Pool } from '../src';
import { PgIdempotencyLedger } from '../src/idempotency/pg-idempotency-ledger';
import { createFixtureContext, FIXTURE_SCHEMA, startPostgres, uuidN, type TestDb } from './support/postgres';

/**
 * I7 slice 1 fix (OQ-352, owner ruling R10, ADR-0007): a ledger may commit a claim before the effect (the communications test
 * send claims its key, then calls the provider with no transaction open). Two additive options of the platform ledger serve it:
 * `pendingLeaseMs` lets a claim with no answer that is older than the lease be taken over (a crashed request), and `release`
 * frees a claim with no answer (a refused or failed send). Without the option the ledger behaves exactly as before.
 */
const TENANT = uuidN(0xe1);
const PROPERTY = uuidN(0xe2);
const ACTOR = uuidN(0xe3);
const T0 = new Date('2026-12-10T10:00:00Z');
const RETENTION_MS = 24 * 3600 * 1000;
const LEASE_MS = 120_000;

let db: TestDb;
let appPool: Pool;

beforeAll(async () => {
  db = await startPostgres();
  appPool = db.appPool;
  await createFixtureContext(db);
}, 180_000);
afterAll(async () => {
  await db?.stop();
});

const claimOf = (key: string, now = T0, requestHash = 'h1'): IdempotencyClaim => ({
  key,
  tenantId: TENANT,
  actorId: ACTOR,
  requestHash,
  now,
});
const withLedger = <T>(lease: number | undefined, fn: (l: PgIdempotencyLedger) => Promise<T>) =>
  withTenantTransaction(appPool, { tenantId: TENANT, propertyId: PROPERTY }, ({ client }) =>
    fn(
      new PgIdempotencyLedger(client, {
        schema: FIXTURE_SCHEMA,
        retentionMs: RETENTION_MS,
        ...(lease === undefined ? {} : { pendingLeaseMs: lease }),
      }),
    ),
  );
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'proceeded';
  } catch (e) {
    if (e instanceof UseCaseAbort) return e.error.code;
    throw e;
  }
};

describe('OQ-352 a committed claim: in progress, lease takeover and release', () => {
  it('OQ-352: a committed claim with no answer is 409 IDEMPOTENCY_IN_PROGRESS for a racer within the lease', async () => {
    expect(await withLedger(LEASE_MS, (l) => l.claim(claimOf('lease-racer-0001')))).toEqual({ kind: 'proceed' });
    const racer = withLedger(LEASE_MS, (l) => l.claim(claimOf('lease-racer-0001', new Date(T0.getTime() + 5_000))));
    expect(await codeOf(racer)).toBe(AppErrorCodes.IDEMPOTENCY_IN_PROGRESS);
  });

  it('OQ-352: after the lease the unanswered claim is taken over as new (a crashed request)', async () => {
    await withLedger(LEASE_MS, (l) => l.claim(claimOf('lease-takeover-01')));
    const later = new Date(T0.getTime() + LEASE_MS);
    expect(await withLedger(LEASE_MS, (l) => l.claim(claimOf('lease-takeover-01', later)))).toEqual({
      kind: 'proceed',
    });
    // The takeover restarts the lease from its own time.
    const soon = new Date(later.getTime() + 1_000);
    expect(await codeOf(withLedger(LEASE_MS, (l) => l.claim(claimOf('lease-takeover-01', soon))))).toBe(
      AppErrorCodes.IDEMPOTENCY_IN_PROGRESS,
    );
  });

  it('ADR-0007: without pendingLeaseMs an unanswered claim stays in progress until the retention (unchanged behaviour)', async () => {
    await withLedger(undefined, (l) => l.claim(claimOf('no-lease-claim-01')));
    const later = new Date(T0.getTime() + LEASE_MS * 10);
    expect(await codeOf(withLedger(undefined, (l) => l.claim(claimOf('no-lease-claim-01', later))))).toBe(
      AppErrorCodes.IDEMPOTENCY_IN_PROGRESS,
    );
  });

  it('OQ-352: release frees an unanswered claim, never an answered one', async () => {
    await withLedger(LEASE_MS, (l) => l.claim(claimOf('release-free-0001')));
    await withLedger(LEASE_MS, (l) => l.release(claimOf('release-free-0001')));
    expect(await withLedger(LEASE_MS, (l) => l.claim(claimOf('release-free-0001', T0, 'h2')))).toEqual({
      kind: 'proceed',
    });
    await withLedger(LEASE_MS, async (l) => {
      await l.claim(claimOf('release-done-0001'));
      await l.complete(claimOf('release-done-0001'), { status: 200, body: { ok: true } });
    });
    await withLedger(LEASE_MS, (l) => l.release(claimOf('release-done-0001')));
    expect(await withLedger(LEASE_MS, (l) => l.claim(claimOf('release-done-0001')))).toEqual({
      kind: 'replay',
      status: 200,
      body: { ok: true },
    });
  });

  it('OQ-352: an answered claim is replayed, not taken over, after the lease', async () => {
    await withLedger(LEASE_MS, async (l) => {
      await l.claim(claimOf('answered-lease-01'));
      await l.complete(claimOf('answered-lease-01'), { status: 200, body: { n: 1 } });
    });
    const later = new Date(T0.getTime() + LEASE_MS * 3);
    expect(await withLedger(LEASE_MS, (l) => l.claim(claimOf('answered-lease-01', later)))).toMatchObject({
      kind: 'replay',
    });
  });
});
