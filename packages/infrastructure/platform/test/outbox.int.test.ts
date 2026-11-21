import type { EventEnvelope } from '@propsquare/contracts';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  UuidV7Generator,
  appendOutboxEvent,
  relayOutboxBatch,
  withSystemTransaction,
  withTenantTransaction,
  type EventPublisher,
} from '../src';
import {
  FIXTURE_SCHEMA,
  PROPERTY_A1,
  TENANT_A,
  TENANT_B,
  createFixtureContext,
  startPostgres,
  uuidN,
  type TestDb,
} from './support/postgres';

const OUTBOX = `${FIXTURE_SCHEMA}.outbox_event`;
const deps = { ids: new UuidV7Generator(), clock: new FixedClock(new Date('2026-04-01T10:00:00Z')) };
const evt = (over: Partial<Parameters<typeof appendOutboxEvent>[2]> = {}) => ({
  type: 'fixture.widget.created.v1',
  tenantId: TENANT_A,
  propertyId: PROPERTY_A1 as string | null,
  aggregateId: uuidN(7),
  payload: { amountMinor: 118_000n, note: 'synthetic' },
  ...over,
});

class MemoryPublisher implements EventPublisher {
  readonly published: EventEnvelope[] = [];
  async publish(events: readonly EventEnvelope[]): Promise<void> {
    this.published.push(...events);
  }
}

let db: TestDb;
beforeAll(async () => {
  db = await startPostgres();
  await createFixtureContext(db);
});
afterAll(async () => {
  await db?.stop();
});
beforeEach(async () => {
  await db.systemPool.query(`DELETE FROM ${OUTBOX}`);
});

const count = async (where = 'true') =>
  Number((await db.systemPool.query(`SELECT count(*) AS c FROM ${OUTBOX} WHERE ${where}`)).rows[0].c);

describe('ADR-0006 outbox append', () => {
  it('ADR-0006: event commits together with the business write and is a full envelope', async () => {
    const env = await withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId: PROPERTY_A1 }, ({ client }) =>
      appendOutboxEvent(client, FIXTURE_SCHEMA, evt({ traceparent: '00-abc-def-01' }), deps),
    );
    expect(env.occurredAt).toBe('2026-04-01T10:00:00.000Z');
    expect(env.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const { rows } = await db.systemPool.query(`SELECT * FROM ${OUTBOX} WHERE id = $1`, [env.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenant_id: TENANT_A,
      property_id: PROPERTY_A1,
      type: 'fixture.widget.created.v1',
      traceparent: '00-abc-def-01',
      attempts: 0,
      published_at: null,
      last_error: null,
    });
    // bigint serialised as a decimal string (BR-MNY-01)
    expect(rows[0].payload).toEqual({ amountMinor: '118000', note: 'synthetic' });
  });

  it('ADR-0006: event disappears when the transaction rolls back', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A }, async ({ client }) => {
        await appendOutboxEvent(client, FIXTURE_SCHEMA, evt(), deps);
        throw new Error('business failure');
      }),
    ).rejects.toThrow('business failure');
    expect(await count()).toBe(0);
  });

  it('ADR-0006: business row and event commit or roll back as one unit', async () => {
    const id = uuidN(70);
    await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, async ({ client }) => {
      await client.query(
        `INSERT INTO ${FIXTURE_SCHEMA}.widget (id, tenant_id, property_id, name) VALUES ($1,$2,$3,'w')`,
        [id, TENANT_A, PROPERTY_A1],
      );
      await appendOutboxEvent(client, FIXTURE_SCHEMA, evt({ aggregateId: id }), deps);
    });
    expect(await count(`aggregate_id = '${id}'`)).toBe(1);
    expect((await db.systemPool.query(`SELECT 1 FROM ${FIXTURE_SCHEMA}.widget WHERE id = $1`, [id])).rowCount).toBe(1);
    await db.systemPool.query(`DELETE FROM ${FIXTURE_SCHEMA}.widget WHERE id = $1`, [id]);
  });

  it('NFR-08: outbox RLS blocks appending an event for a different tenant than the context', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
        appendOutboxEvent(client, FIXTURE_SCHEMA, evt({ tenantId: TENANT_B, propertyId: null }), deps),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    expect(await count()).toBe(0);
  });

  it('ADR-0006: rejects malformed event types and non-UUID ids without writing', async () => {
    const bad: Array<Partial<ReturnType<typeof evt>>> = [
      { type: 'Bad.Type' },
      { type: 'fixture.widget.created' },
      { type: 'fixture.widget.created.v0' },
      { type: 'a.b.c.v1; DROP TABLE x' },
      { tenantId: 'nope' },
      { aggregateId: 'nope' },
      { propertyId: 'nope' },
    ];
    for (const b of bad) {
      await expect(
        withTenantTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
          appendOutboxEvent(client, FIXTURE_SCHEMA, evt(b), deps),
        ),
      ).rejects.toThrow();
    }
    expect(await count()).toBe(0);
  });

  it('ADR-0006: rejects an invalid schema name (no SQL interpolation of untrusted input)', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
        appendOutboxEvent(client, 'x; DROP SCHEMA platform', evt(), deps),
      ),
    ).rejects.toThrow(/invalid schema name/);
  });
});

describe('ADR-0006 outbox relay', () => {
  const seed = async (n: number) => {
    await withSystemTransaction(db.systemPool, async ({ client }) => {
      for (let i = 0; i < n; i++) {
        const tenant = i % 2 === 0 ? TENANT_A : TENANT_B;
        await appendOutboxEvent(
          client,
          FIXTURE_SCHEMA,
          evt({ tenantId: tenant, propertyId: null, aggregateId: uuidN(i + 1) }),
          {
            ids: deps.ids,
            clock: deps.clock,
          },
        );
      }
    });
  };

  it('ADR-0006: relay publishes each event once across tenants and marks it published; second call publishes nothing', async () => {
    await seed(5);
    const pub = new MemoryPublisher();
    const r1 = await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, pub);
    expect(r1).toEqual({ schema: FIXTURE_SCHEMA, published: 5 });
    expect(pub.published).toHaveLength(5);
    expect(new Set(pub.published.map((e) => e.id)).size).toBe(5);
    expect(new Set(pub.published.map((e) => e.tenantId))).toEqual(new Set([TENANT_A, TENANT_B]));
    expect(pub.published[0]).toMatchObject({
      type: 'fixture.widget.created.v1',
      occurredAt: '2026-04-01T10:00:00.000Z',
    });
    expect(await count('published_at IS NOT NULL AND attempts = 1')).toBe(5);

    const r2 = await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, pub);
    expect(r2.published).toBe(0);
    expect(pub.published).toHaveLength(5);
  });

  it('ADR-0006: relay respects batch size', async () => {
    await seed(7);
    const pub = new MemoryPublisher();
    expect((await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, pub, { batchSize: 3 })).published).toBe(3);
    expect((await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, pub, { batchSize: 3 })).published).toBe(3);
    expect((await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, pub, { batchSize: 3 })).published).toBe(1);
    expect(pub.published).toHaveLength(7);
  });

  it('ADR-0006: relay preserves the envelope fields written by the append (round trip)', async () => {
    const env = await withTenantTransaction(db.appPool, { tenantId: TENANT_A, propertyId: PROPERTY_A1 }, ({ client }) =>
      appendOutboxEvent(client, FIXTURE_SCHEMA, evt({ traceparent: '00-t-s-01' }), deps),
    );
    const pub = new MemoryPublisher();
    await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, pub);
    expect(pub.published).toEqual([{ ...env, payload: { amountMinor: '118000', note: 'synthetic' } }]);
  });

  it('ADR-0006: a failing publisher leaves rows unpublished, increments attempts and records last_error', async () => {
    await seed(3);
    const failing: EventPublisher = {
      async publish() {
        throw new Error('redis is down');
      },
    };
    const r = await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, failing);
    expect(r.published).toBe(0);
    expect(r.error).toBe('redis is down');
    const { rows } = await db.systemPool.query(`SELECT published_at, attempts, last_error FROM ${OUTBOX}`);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.published_at).toBeNull();
      expect(row.attempts).toBe(1);
      expect(row.last_error).toBe('redis is down');
    }
    // second failure increments again
    await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, failing);
    expect((await db.systemPool.query(`SELECT DISTINCT attempts FROM ${OUTBOX}`)).rows).toEqual([{ attempts: 2 }]);

    // recovery: publisher works again, rows published and last_error cleared (re-relay is idempotent)
    const pub = new MemoryPublisher();
    expect((await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, pub)).published).toBe(3);
    const after = await db.systemPool.query(`SELECT attempts, last_error, published_at FROM ${OUTBOX}`);
    for (const row of after.rows) {
      expect(row.attempts).toBe(3);
      expect(row.last_error).toBeNull();
      expect(row.published_at).not.toBeNull();
    }
  });

  it('ADR-0006: relay never marks rows published when the publisher fails midway (all-or-nothing batch)', async () => {
    await seed(4);
    let calls = 0;
    const flaky: EventPublisher = {
      async publish() {
        calls++;
        throw new Error('partial');
      },
    };
    await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, flaky, { batchSize: 2 });
    expect(calls).toBe(1);
    expect(await count('published_at IS NOT NULL')).toBe(0);
  });

  it('ADR-0006: two concurrent relays never publish the same event (FOR UPDATE SKIP LOCKED)', async () => {
    const TOTAL = 200;
    await seed(TOTAL);
    const poolA = db.pool('ps_system', 2);
    const poolB = db.pool('ps_system', 2);
    const pubA = new MemoryPublisher();
    const pubB = new MemoryPublisher();
    // Slow publishers widen the window in which both relays hold claimed batches at once.
    const slow = (p: MemoryPublisher): EventPublisher => ({
      async publish(events) {
        await new Promise((r) => setTimeout(r, 20));
        await p.publish(events);
      },
    });
    const drain = async (pool: typeof poolA, pub: MemoryPublisher) => {
      for (;;) {
        const r = await relayOutboxBatch(pool, FIXTURE_SCHEMA, slow(pub), { batchSize: 50 });
        if (r.error) throw new Error(r.error);
        if (r.published === 0) return;
      }
    };
    await Promise.all([drain(poolA, pubA), drain(poolB, pubB)]);

    const idsA = new Set(pubA.published.map((e) => e.id));
    const idsB = new Set(pubB.published.map((e) => e.id));
    expect(idsA.size).toBe(pubA.published.length);
    expect(idsB.size).toBe(pubB.published.length);
    expect([...idsA].filter((id) => idsB.has(id))).toEqual([]);
    expect(idsA.size + idsB.size).toBe(TOTAL);
    const all = new Set((await db.systemPool.query(`SELECT id FROM ${OUTBOX}`)).rows.map((r) => r.id));
    expect(new Set([...idsA, ...idsB])).toEqual(all);
    expect(await count('published_at IS NULL')).toBe(0);
    expect(await count('attempts <> 1')).toBe(0);
    expect(idsA.size).toBeGreaterThan(0);
    expect(idsB.size).toBeGreaterThan(0);
  });

  it('ADR-0006: relay skips rows locked by another transaction', async () => {
    await seed(4);
    const holder = await db.pool('ps_system', 1).connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM ${OUTBOX} ORDER BY id LIMIT 2 FOR UPDATE`);
      const pub = new MemoryPublisher();
      const r = await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, pub, { batchSize: 10 });
      expect(r.published).toBe(2);
      await holder.query('ROLLBACK');
      expect((await relayOutboxBatch(db.systemPool, FIXTURE_SCHEMA, pub, { batchSize: 10 })).published).toBe(2);
      expect(new Set(pub.published.map((e) => e.id)).size).toBe(4);
    } finally {
      holder.release();
    }
  });
});
