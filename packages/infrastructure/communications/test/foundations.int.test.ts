import { UuidV7Generator, withTenantTransaction, type Pool } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMMUNICATIONS_SCHEMA, COMMUNICATIONS_FOUNDATION_TABLES } from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 0 (ADR-0018, ADR-0004, ADR-0006, NFR-08): migration 0113 creates the `communications` schema with its outbox, inbox
 * and idempotency tables, RLS enabled and forced, the tenant policy on each, the relay's narrow grant to ps_system and no access
 * for ps_readonly. The tables are empty in slice 0, so the isolation proof seeds one row per table as the superuser.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const TENANT_A = ids.next();
const TENANT_B = ids.next();

beforeAll(async () => {
  db = await startDb();
  for (const t of [TENANT_A, TENANT_B]) await seed(t);
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

async function seed(tenantId: string): Promise<void> {
  await db.superPool.query(
    `INSERT INTO communications.outbox_event (id, tenant_id, property_id, type, aggregate_id, payload, occurred_at)
     VALUES ($1, $2, NULL, 'communications.message.queued.v1', $3, '{}'::jsonb, now())`,
    [ids.next(), tenantId, ids.next()],
  );
  await db.superPool.query(
    `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ('communications.intake', $1, $2)`,
    [ids.next(), tenantId],
  );
  await db.superPool.query(
    `INSERT INTO communications.idempotency_key (tenant_id, key, request_hash) VALUES ($1, $2, 'h')`,
    [tenantId, ids.next()],
  );
}

const countIn = async (pool: Pool, tenantId: string, table: string, ofTenant: string) =>
  withTenantTransaction(pool, { tenantId }, async (tx) => {
    const r = await tx.client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.${table} WHERE tenant_id = $1`,
      [ofTenant],
    );
    return r.rows[0]?.n ?? -1;
  });

/** A transaction as ps_app that never sets app.tenant_id (fail closed, ADR-0004). */
async function countWithoutTenant(table: string): Promise<number> {
  const client = await db.appPool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM communications.${table}`);
    await client.query('ROLLBACK');
    return r.rows[0]?.n ?? -1;
  } finally {
    client.release();
  }
}

describe('ADR-0018 / ADR-0004 the communications schema (migration 0113)', () => {
  it('ADR-0018: the schema holds the outbox, inbox and idempotency tables (later slices add their own)', async () => {
    expect(COMMUNICATIONS_SCHEMA).toBe('communications');
    const { rows } = await db.superPool.query<{ relname: string }>(
      `SELECT relname FROM pg_class WHERE relnamespace = 'communications'::regnamespace AND relkind IN ('r','p') ORDER BY 1`,
    );
    expect(rows.map((r) => r.relname)).toEqual(expect.arrayContaining([...COMMUNICATIONS_FOUNDATION_TABLES]));
  });

  it('NFR-08: RLS is enabled and forced on every table, each with the tenant policy reading platform.current_tenant_id()', async () => {
    const { rows } = await db.superPool.query<{ relname: string; on: boolean; forced: boolean }>(
      `SELECT relname, relrowsecurity AS on, relforcerowsecurity AS forced
         FROM pg_class WHERE relnamespace = 'communications'::regnamespace AND relkind IN ('r','p')`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(COMMUNICATIONS_FOUNDATION_TABLES.length);
    for (const r of rows) expect([r.relname, r.on, r.forced]).toEqual([r.relname, true, true]);
    const policies = await db.superPool.query<{
      tablename: string;
      policyname: string;
      qual: string;
      with_check: string;
    }>(`SELECT tablename, policyname, qual, with_check FROM pg_policies WHERE schemaname = 'communications'`);
    expect(policies.rows.map((p) => `${p.tablename}.${p.policyname}`)).toEqual(
      expect.arrayContaining(COMMUNICATIONS_FOUNDATION_TABLES.map((t) => `${t}.tenant_isolation`)),
    );
    for (const p of policies.rows.filter((x) => x.policyname === 'tenant_isolation')) {
      expect(p.qual).toContain('current_tenant_id()');
      expect(p.with_check).toContain('current_tenant_id()');
    }
  });

  it('ADR-0006 H-1: ps_system may only read and mark the outbox; ps_readonly has no access to the schema', async () => {
    const { rows } = await db.superPool.query<{ grantee: string; table_name: string; privilege_type: string }>(
      `SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'communications' AND grantee IN ('ps_system', 'ps_readonly') ORDER BY 1, 2, 3`,
    );
    expect(rows.map((r) => `${r.grantee}:${r.table_name}:${r.privilege_type}`)).toEqual([
      'ps_system:outbox_event:SELECT',
      'ps_system:outbox_event:UPDATE',
    ]);
    const usage = await db.superPool.query<{ app: boolean; system: boolean; readonly: boolean }>(
      `SELECT has_schema_privilege('ps_app', 'communications', 'USAGE') AS app,
              has_schema_privilege('ps_system', 'communications', 'USAGE') AS system,
              has_schema_privilege('ps_readonly', 'communications', 'USAGE') AS readonly`,
    );
    expect(usage.rows[0]).toEqual({ app: true, system: true, readonly: false });
  });

  it('ADR-0006: ps_app writes the outbox, inbox and idempotency rows of its own tenant', async () => {
    await withTenantTransaction(db.appPool, { tenantId: TENANT_A }, async (tx) => {
      await tx.client.query(
        `INSERT INTO communications.outbox_event (id, tenant_id, type, aggregate_id, payload, occurred_at)
         VALUES ($1, $2, 'communications.message.queued.v1', $3, '{}'::jsonb, now())`,
        [ids.next(), TENANT_A, ids.next()],
      );
      await tx.client.query(
        `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ('communications.intake', $1, $2)`,
        [ids.next(), TENANT_A],
      );
      await tx.client.query(
        `INSERT INTO communications.idempotency_key (tenant_id, key, request_hash) VALUES ($1, $2, 'h')`,
        [TENANT_A, ids.next()],
      );
    });
  });
});

describe('@isolation NFR-08 communications tables: tenant B never sees tenant A, and no tenant context sees nothing', () => {
  it.each([...COMMUNICATIONS_FOUNDATION_TABLES])(
    'NFR-08: %s: tenant B reads 0 rows of tenant A (and the reverse); each tenant reads its own',
    async (table) => {
      expect(await countIn(db.appPool, TENANT_B, table, TENANT_A)).toBe(0);
      expect(await countIn(db.appPool, TENANT_A, table, TENANT_B)).toBe(0);
      expect(await countIn(db.appPool, TENANT_A, table, TENANT_A)).toBeGreaterThan(0);
      expect(await countIn(db.appPool, TENANT_B, table, TENANT_B)).toBeGreaterThan(0);
    },
  );

  it.each([...COMMUNICATIONS_FOUNDATION_TABLES])(
    'NFR-08: %s: a missing app.tenant_id yields no rows',
    async (table) => {
      expect(await countWithoutTenant(table)).toBe(0);
    },
  );

  it('NFR-08: ps_app under tenant B cannot write a row for tenant A (WITH CHECK)', async () => {
    await expect(
      withTenantTransaction(db.appPool, { tenantId: TENANT_B }, (tx) =>
        tx.client.query(
          `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ('communications.intake', $1, $2)`,
          [ids.next(), TENANT_A],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
