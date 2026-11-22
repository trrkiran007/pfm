import { FixedClock } from '@propsquare/shared-kernel';
import { idempotentWrite, UseCaseAbort, type IdempotencyClaim } from '@propsquare/application-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolClient } from '../src/db/pool';
import { PgIdempotencyLedger } from '../src/idempotency/pg-idempotency-ledger';
import { withTenantTransaction, type Pool } from '../src';
import { createFixtureContext, FIXTURE_SCHEMA, startPostgres, uuidN, type TestDb } from './support/postgres';
import { requestFingerprint } from '../src/idempotency/fingerprint';
import { purgeExpiredIdempotencyKeys } from '../src/idempotency/purge';

const TENANT_A = uuidN(0xa1);
const TENANT_B = uuidN(0xb1);
const PROPERTY = uuidN(0xc1);
const ACTOR_1 = uuidN(0xd1);
const ACTOR_2 = uuidN(0xd2);
const T0 = new Date('2026-11-22T10:00:00Z');
const RETENTION_MS = 24 * 3600 * 1000;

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

const hash = (body: unknown) => requestFingerprint({ method: 'POST', route: '/widgets', body });

function claimOf(over: Partial<IdempotencyClaim> & { body?: unknown } = {}): IdempotencyClaim {
  return {
    key: over.key ?? `key-${Math.random().toString(36).slice(2, 12)}-abcdef`,
    tenantId: over.tenantId ?? TENANT_A,
    actorId: over.actorId ?? ACTOR_1,
    requestHash: over.requestHash ?? hash(over.body ?? { name: 'w' }),
    now: over.now ?? T0,
  };
}

/** One unit of work on the fixture schema: an idempotent insert of a widget, as a real use case would do. */
function writeWidget(claim: IdempotencyClaim, name: string, retentionMs = RETENTION_MS) {
  return withTenantTransaction(appPool, { tenantId: claim.tenantId, propertyId: PROPERTY }, async ({ client }) => {
    const ledger = new PgIdempotencyLedger(client, { schema: FIXTURE_SCHEMA, retentionMs });
    return idempotentWrite(ledger, claim, async () => {
      const id = `w-${name}`;
      await client.query(
        `INSERT INTO ${FIXTURE_SCHEMA}.widget (id, tenant_id, property_id, name) VALUES (gen_random_uuid(), $1, $2, $3)`,
        [claim.tenantId, PROPERTY, name],
      );
      return { status: 201, body: { id, name } };
    });
  });
}

async function widgetCount(tenantId: string): Promise<number> {
  return withTenantTransaction(appPool, { tenantId, propertyId: null }, async ({ client }) => {
    const r = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${FIXTURE_SCHEMA}.widget`);
    return Number(r.rows[0]?.n ?? 0);
  });
}

describe('ADR-0007 idempotent writes persist the claim with the effect (platform ledger)', () => {
  it('ADR-0007: Given a new key, When the effect commits, Then the widget and the stored response commit together', async () => {
    const claim = claimOf({ key: 'commit-together-0001', body: { name: 'alpha' } });
    const before = await widgetCount(TENANT_A);
    const result = await writeWidget(claim, 'alpha');
    expect(result).toEqual({ status: 201, body: { id: 'w-alpha', name: 'alpha' }, replayed: false });
    expect((await widgetCount(TENANT_A)) - before).toBe(1);
  });

  it('ADR-0007: Given a completed key with the same payload, When repeated, Then the first response is replayed and no second widget is written', async () => {
    const claim = claimOf({ key: 'replay-same-0001', body: { name: 'beta' } });
    await writeWidget(claim, 'beta');
    const before = await widgetCount(TENANT_A);
    const again = await writeWidget(claim, 'beta-again');
    expect(again).toEqual({ status: 201, body: { id: 'w-beta', name: 'beta' }, replayed: true });
    expect(await widgetCount(TENANT_A)).toBe(before);
  });

  it('ADR-0007: Given a completed key with a different payload, When repeated, Then 422 IDEMPOTENCY_KEY_REUSED and nothing is written', async () => {
    const key = 'reused-payload-0001';
    await writeWidget(claimOf({ key, body: { name: 'gamma' } }), 'gamma');
    const before = await widgetCount(TENANT_A);
    const other = claimOf({ key, body: { name: 'gamma-changed' } });
    await expect(writeWidget(other, 'gamma-changed')).rejects.toBeInstanceOf(UseCaseAbort);
    await expect(writeWidget(other, 'gamma-changed')).rejects.toMatchObject({
      error: { code: 'IDEMPOTENCY_KEY_REUSED' },
    });
    expect(await widgetCount(TENANT_A)).toBe(before);
  });

  it('ADR-0007: Given an effect that rolls back, When the same key is sent again, Then no claim survives and the retry proceeds', async () => {
    const claim = claimOf({ key: 'rollback-retry-0001', body: { name: 'delta' } });
    await expect(
      withTenantTransaction(appPool, { tenantId: TENANT_A, propertyId: PROPERTY }, async ({ client }) => {
        const ledger = new PgIdempotencyLedger(client, { schema: FIXTURE_SCHEMA, retentionMs: RETENTION_MS });
        await idempotentWrite(ledger, claim, async () => {
          throw new Error('effect failed');
        });
      }),
    ).rejects.toThrow('effect failed');
    const retry = await writeWidget(claim, 'delta');
    expect(retry.replayed).toBe(false);
  });

  it('ADR-0007: Given one key used by two actors of the same tenant, Then the keys are scoped per actor and both proceed', async () => {
    const key = 'per-actor-scope-0001';
    const first = await writeWidget(claimOf({ key, actorId: ACTOR_1, body: { name: 'eps' } }), 'eps-1');
    const second = await writeWidget(claimOf({ key, actorId: ACTOR_2, body: { name: 'eps' } }), 'eps-2');
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(false);
  });

  it('ADR-0007: Given a key used in tenant A, When tenant B sends it, Then tenant B cannot see it (RLS) and the write proceeds', async () => {
    const key = 'per-tenant-scope-0001';
    await writeWidget(claimOf({ key, tenantId: TENANT_A, body: { name: 'zeta' } }), 'zeta-a');
    const other = await writeWidget(claimOf({ key, tenantId: TENANT_B, body: { name: 'zeta' } }), 'zeta-b');
    expect(other.replayed).toBe(false);
  });

  it('ADR-0007: Given a claim older than the retention, When the key is sent again, Then it is expired and the write proceeds as new', async () => {
    const key = 'retention-expiry-0001';
    const old = claimOf({ key, body: { name: 'eta' }, now: T0 });
    await writeWidget(old, 'eta', RETENTION_MS);
    const later = claimOf({ key, body: { name: 'eta' }, now: new Date(T0.getTime() + RETENTION_MS + 60_000) });
    const again = await writeWidget(later, 'eta-later', RETENTION_MS);
    expect(again.replayed).toBe(false);
  });

  it('ADR-0007: the ledger honours the clock it is given, so a claim inside the retention still replays', async () => {
    const clock = new FixedClock(T0);
    const key = 'retention-inside-0001';
    await writeWidget(claimOf({ key, body: { name: 'theta' }, now: clock.now() }), 'theta');
    clock.advanceMs(RETENTION_MS - 60_000);
    const again = await writeWidget(claimOf({ key, body: { name: 'theta' }, now: clock.now() }), 'theta-2');
    expect(again.replayed).toBe(true);
  });

  it('ADR-0007 @concurrency: Given 20 parallel requests with one key, Then exactly one effect runs and the others replay its response', async () => {
    const key = 'parallel-same-key-0001';
    const claim = claimOf({ key, body: { name: 'iota' } });
    const before = await widgetCount(TENANT_A);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => writeWidget(claim, `iota-${i}`)));
    expect(await widgetCount(TENANT_A)).toBe(before + 1);
    const fresh = results.filter((r) => !r.replayed);
    expect(fresh).toHaveLength(1);
    for (const r of results) expect(r.body).toEqual(fresh[0]?.body);
  }, 120_000);
});

describe('m2 expired idempotency keys are purged in batches on a simulated clock', () => {
  const PURGE_TENANT = uuidN(0xe1);

  it('m2: Given five expired keys and one live key, When purged in batches of two, Then only the expired keys go and each batch is its own call', async () => {
    const expiredAt = T0;
    for (let i = 0; i < 5; i++) {
      await writeWidget(
        claimOf({ tenantId: PURGE_TENANT, key: `purge-expired-${i}-0001`, body: { name: `p${i}` }, now: expiredAt }),
        `purge-${i}`,
        RETENTION_MS,
      );
    }
    const liveAt = new Date(T0.getTime() + RETENTION_MS);
    await writeWidget(
      claimOf({ tenantId: PURGE_TENANT, key: 'purge-live-0001', body: { name: 'live' }, now: liveAt }),
      'purge-live',
      RETENTION_MS,
    );

    // The simulated clock is one minute past the expiry of the first five keys.
    const now = new Date(T0.getTime() + RETENTION_MS + 60_000);
    const purged: number[] = [];
    for (let batch = 0; batch < 5; batch++) {
      purged.push(
        await withTenantTransaction(appPool, { tenantId: PURGE_TENANT, propertyId: null }, ({ client }) =>
          purgeExpiredIdempotencyKeys(client, {
            schema: FIXTURE_SCHEMA,
            cutoff: new Date(now.getTime() - RETENTION_MS),
            batchSize: 2,
          }),
        ),
      );
    }
    expect(purged).toEqual([2, 2, 1, 0, 0]);
    const remaining = await withTenantTransaction(
      appPool,
      { tenantId: PURGE_TENANT, propertyId: null },
      async ({ client }) => {
        const r = await client.query<{ key: string }>(
          `SELECT key FROM ${FIXTURE_SCHEMA}.idempotency_key WHERE tenant_id = $1`,
          [PURGE_TENANT],
        );
        return r.rows.map((row) => row.key);
      },
    );
    expect(remaining).toEqual([expect.stringContaining('purge-live-0001')]);
  });
});

describe('m1 expired-key takeover is serialised by the claim row', () => {
  it('ADR-0007 @concurrency (m1): Given an expired key reused by two transactions, When the early one has read the expired row before the late one takes it over, Then exactly one effect runs', async () => {
    const key = 'expired-takeover-race-0001';
    await writeWidget(claimOf({ key, body: { name: 'kappa' }, now: T0 }), 'kappa-old', RETENTION_MS);
    const reuse = claimOf({ key, body: { name: 'kappa' }, now: new Date(T0.getTime() + RETENTION_MS + 60_000) });
    const proceeded: string[] = [];
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    let markEarlyRead!: () => void;
    const earlyRead = new Promise<void>((resolve) => (markEarlyRead = resolve));
    let markLateReturned!: () => void;
    const lateReturned = new Promise<void>((resolve) => (markLateReturned = resolve));

    // The early claim pauses right after it has read the (expired) row, until the late claim has returned or 400 ms
    // have passed. A correct ledger makes the late claim wait for the early transaction, so the pause then times out.
    const early = withTenantTransaction(appPool, { tenantId: TENANT_A, propertyId: PROPERTY }, async ({ client }) => {
      const paused = {
        query: async (sql: string, params?: unknown[]) => {
          const result = await client.query(sql, params as never);
          if (/SELECT request_hash/.test(sql)) {
            markEarlyRead();
            await Promise.race([lateReturned, sleep(400)]);
          }
          return result;
        },
      } as unknown as PoolClient;
      const ledger = new PgIdempotencyLedger(paused, { schema: FIXTURE_SCHEMA, retentionMs: RETENTION_MS });
      const decision = await ledger.claim(reuse);
      if (decision.kind === 'proceed') {
        proceeded.push('early');
        await ledger.complete(reuse, { status: 201, body: { id: 'w-kappa' } });
      }
      return decision.kind;
    });

    await earlyRead;
    const late = withTenantTransaction(appPool, { tenantId: TENANT_A, propertyId: PROPERTY }, async ({ client }) => {
      const ledger = new PgIdempotencyLedger(client, { schema: FIXTURE_SCHEMA, retentionMs: RETENTION_MS });
      const decision = await ledger.claim(reuse);
      markLateReturned();
      if (decision.kind === 'proceed') {
        proceeded.push('late');
        await ledger.complete(reuse, { status: 201, body: { id: 'w-kappa' } });
      }
      return decision.kind;
    });

    const [earlyKind, lateKind] = await Promise.all([early, late]);
    expect(proceeded).toHaveLength(1);
    expect([earlyKind, lateKind].sort()).toEqual(['proceed', 'replay']);
  }, 60_000);
});
