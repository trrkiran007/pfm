import { UuidV7Generator, createPool, withTenantTransaction, type Pool } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMMUNICATIONS_FOUNDATION_TABLES } from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 0 follow-up (NFR-08, ADR-0004, ADR-0006 H-1): the write side of tenant isolation on every communications table, FORCE
 * RLS proven for the owner, an empty app.tenant_id failing closed, and ps_system's narrow grant proven by behaviour, not only
 * by information_schema (which does not list column-level grants).
 */
let db: TestDb;
let migratorPool: Pool;
const ids = new UuidV7Generator();
const TENANT_A = ids.next();
const TENANT_B = ids.next();

const insertSql: Record<string, (tenantId: string) => [string, unknown[]]> = {
  outbox_event: (t) => [
    `INSERT INTO communications.outbox_event (id, tenant_id, type, aggregate_id, payload, occurred_at)
     VALUES ($1, $2, 'communications.message.queued.v1', $3, '{}'::jsonb, now())`,
    [ids.next(), t, ids.next()],
  ],
  inbox_event: (t) => [
    `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ('communications.intake', $1, $2)`,
    [ids.next(), t],
  ],
  idempotency_key: (t) => [
    `INSERT INTO communications.idempotency_key (tenant_id, key, request_hash) VALUES ($1, $2, 'h')`,
    [t, ids.next()],
  ],
};

beforeAll(async () => {
  db = await startDb();
  const uri = new URL(db.container.getConnectionUri());
  migratorPool = createPool({
    connectionString: `postgres://ps_migrator:ps_migrator_local@${uri.host}${uri.pathname}`,
    max: 2,
    applicationName: 'propsquare-infra-test',
  });
  migratorPool.on('error', () => undefined);
  for (const t of [TENANT_A, TENANT_B])
    for (const table of COMMUNICATIONS_FOUNDATION_TABLES) {
      const [sql, params] = insertSql[table]!(t);
      await db.superPool.query(sql, params);
    }
}, 240_000);
afterAll(async () => {
  await migratorPool?.end().catch(() => undefined);
  await db?.stop();
});

describe('@isolation NFR-08 communications tables: cross-tenant writes', () => {
  it.each([...COMMUNICATIONS_FOUNDATION_TABLES])(
    'NFR-08: %s: tenant B cannot insert a row for tenant A',
    async (table) => {
      const [sql, params] = insertSql[table]!(TENANT_A);
      await expect(
        withTenantTransaction(db.appPool, { tenantId: TENANT_B }, (tx) => tx.client.query(sql, params)),
      ).rejects.toMatchObject({ code: '42501' });
    },
  );

  it.each([...COMMUNICATIONS_FOUNDATION_TABLES])(
    'NFR-08: %s: tenant B updates and deletes 0 rows of tenant A, and cannot move its own row to tenant A',
    async (table) => {
      await withTenantTransaction(db.appPool, { tenantId: TENANT_B }, async (tx) => {
        const u = await tx.client.query(
          `UPDATE communications.${table} SET tenant_id = tenant_id WHERE tenant_id = $1`,
          [TENANT_A],
        );
        expect(u.rowCount).toBe(0);
        const d = await tx.client.query(`DELETE FROM communications.${table} WHERE tenant_id = $1`, [TENANT_A]);
        expect(d.rowCount).toBe(0);
      }).catch((e: { code?: string }) => {
        // ps_app may lack UPDATE/DELETE on a table; a refusal is also isolation.
        expect(e.code).toBe('42501');
      });
      await expect(
        withTenantTransaction(db.appPool, { tenantId: TENANT_B }, (tx) =>
          tx.client.query(`UPDATE communications.${table} SET tenant_id = $1 WHERE tenant_id = $2`, [
            TENANT_A,
            TENANT_B,
          ]),
        ),
      ).rejects.toMatchObject({ code: '42501' });
      const { rows } = await db.superPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM communications.${table} WHERE tenant_id = $1`,
        [TENANT_A],
      );
      expect(rows[0]!.n).toBeGreaterThan(0);
    },
  );
});

describe('@isolation NFR-08 fail closed: empty context and the table owner', () => {
  it.each([...COMMUNICATIONS_FOUNDATION_TABLES])(
    'NFR-08: %s: app.tenant_id set to empty yields no rows',
    async (table) => {
      const c = await db.appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.tenant_id', '', true)`);
        const r = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM communications.${table}`);
        expect(r.rows[0]!.n).toBe(0);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    },
  );

  it.each([...COMMUNICATIONS_FOUNDATION_TABLES])(
    'ADR-0004: %s: FORCE RLS: the owner (ps_migrator) without a tenant reads 0 rows and cannot insert',
    async (table) => {
      const c = await migratorPool.connect();
      try {
        await c.query('BEGIN');
        const r = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM communications.${table}`);
        expect(r.rows[0]!.n).toBe(0);
        const [sql, params] = insertSql[table]!(TENANT_A);
        await expect(c.query(sql, params)).rejects.toMatchObject({ code: '42501' });
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    },
  );
});

describe('ADR-0006 H-1 ps_system by behaviour', () => {
  const refused = async (sql: string, params: unknown[] = []) => {
    const c = await db.systemPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      await expect(c.query(sql, params)).rejects.toMatchObject({ code: '42501' });
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  };

  it('ADR-0006: ps_system cannot read the inbox or the idempotency store, even one column', async () => {
    await refused(`SELECT event_id FROM communications.inbox_event`);
    await refused(`SELECT key FROM communications.idempotency_key`);
    await refused(`SELECT tenant_id FROM communications.idempotency_key`);
  });

  it('ADR-0006: ps_system cannot insert into or delete from the outbox', async () => {
    const [sql, params] = insertSql.outbox_event!(TENANT_A);
    await refused(sql, params);
    await refused(`DELETE FROM communications.outbox_event`);
  });
});
