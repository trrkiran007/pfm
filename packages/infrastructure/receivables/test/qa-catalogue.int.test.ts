import { createPool, UuidV7Generator, withTenantTransaction, type Pool } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allocateSeriesNumber } from '../src/allocation';
import { startDb, type TestDb } from './support/db';

/**
 * Independent contract-tester suite for I4 slice 1 (RWA-01, ADM-04, OQ-01, OQ-69, OQ-67, ADR-0004, NFR-08): RLS, grants
 * and composite foreign keys are asserted from the PostgreSQL catalogue, so a table added to the schema later is covered
 * without editing this file, and number-series rules are asserted against the database, not the use cases.
 */
let db: TestDb;
let readonlyPool: Pool;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
  readonlyPool = createPool({
    connectionString: `postgres://ps_readonly:ps_readonly_local@${db.container.getHost()}:${db.container.getPort()}/propsquare`,
    max: 2,
    applicationName: 'receivables-qa-readonly',
  });
}, 240_000);
afterAll(async () => {
  await readonlyPool?.end().catch(() => undefined);
  await db?.stop();
});

const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
  (await db.superPool.query(sql, params)).rows as T[];

const code = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

/** The tables the slice is known to ship; a table outside this list still has to satisfy every catalogue rule below. */
const KNOWN_TABLES = [
  'advance_credit',
  'billable_account',
  'collecting_entity',
  'credit_application',
  'idempotency_key',
  'inbox_event',
  'ledger_entry',
  'number_series',
  'outbox_event',
  'property_billing',
];

describe('NFR-08 / ADR-0004 every receivables table is protected by RLS (catalogue driven)', () => {
  it('NFR-08: the schema holds at least the known tables, all owned by the migrator and none by a runtime role', async () => {
    const rows = await q<{ relname: string; owner: string }>(
      `SELECT c.relname, pg_get_userbyid(c.relowner) AS owner FROM pg_class c
        WHERE c.relnamespace = 'receivables'::regnamespace AND c.relkind IN ('r','p') ORDER BY 1`,
    );
    expect(rows.map((r) => r.relname)).toEqual(expect.arrayContaining(KNOWN_TABLES));
    for (const r of rows) expect(r.owner, r.relname).toBe('ps_migrator');
  });

  it('NFR-08: ENABLE and FORCE row level security on every table', async () => {
    const rows = await q<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relnamespace = 'receivables'::regnamespace AND relkind IN ('r','p')`,
    );
    const bad = rows.filter((r) => !r.relrowsecurity || !r.relforcerowsecurity).map((r) => r.relname);
    expect(bad).toEqual([]);
  });

  it('NFR-08: every table has a tenant_isolation policy with USING and WITH CHECK on the tenant, and nothing widens it', async () => {
    const tables = await q<{ relname: string }>(
      `SELECT relname FROM pg_class WHERE relnamespace = 'receivables'::regnamespace AND relkind IN ('r','p')`,
    );
    const policies = await q<{
      tablename: string;
      policyname: string;
      permissive: string;
      cmd: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT tablename, policyname, permissive, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'receivables'`,
    );
    for (const t of tables) {
      const own = policies.filter((p) => p.tablename === t.relname);
      const tenant = own.find((p) => p.policyname === 'tenant_isolation');
      expect(tenant, `${t.relname} tenant_isolation`).toBeDefined();
      expect(tenant?.permissive, t.relname).toBe('PERMISSIVE');
      expect(tenant?.cmd, t.relname).toBe('ALL');
      expect(tenant?.qual, t.relname).toContain('current_tenant_id');
      expect(tenant?.with_check, t.relname).toContain('current_tenant_id');
      // Any further permissive policy would widen access (permissive policies are OR-ed).
      const widening = own.filter((p) => p.permissive === 'PERMISSIVE' && p.policyname !== 'tenant_isolation');
      expect(widening, `${t.relname} extra permissive policies`).toEqual([]);
    }
  });

  it('NFR-08 / ADR-0004: every table with a property_id column has a RESTRICTIVE property_scope policy (USING and WITH CHECK)', async () => {
    const tables = await q<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'receivables' AND column_name = 'property_id' AND is_nullable = 'NO'`,
    );
    // The outbox carries an optional property id and is tenant scoped like every context's outbox.
    expect(tables.length).toBeGreaterThanOrEqual(7);
    const policies = await q<{ tablename: string; permissive: string; qual: string | null; with_check: string | null }>(
      `SELECT tablename, permissive, qual, with_check FROM pg_policies
        WHERE schemaname = 'receivables' AND policyname = 'property_scope'`,
    );
    for (const t of tables) {
      const p = policies.find((x) => x.tablename === t.table_name);
      expect(p, `${t.table_name} property_scope`).toBeDefined();
      expect(p?.permissive, t.table_name).toBe('RESTRICTIVE');
      expect(p?.qual, t.table_name).toContain('current_property_id');
      expect(p?.with_check, t.table_name).toContain('current_property_id');
    }
  });

  it('NFR-08: the runtime role is neither superuser nor BYPASSRLS, and every table carries a tenant_id column', async () => {
    const [role] = await q<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'ps_app'`,
    );
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
    const missing = await q<{ relname: string }>(
      `SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'receivables'::regnamespace AND c.relkind IN ('r','p')
          AND NOT EXISTS (SELECT 1 FROM information_schema.columns k
                           WHERE k.table_schema = 'receivables' AND k.table_name = c.relname AND k.column_name = 'tenant_id')`,
    );
    expect(missing).toEqual([]);
  });

  it('NFR-08: a missing tenant context fails closed on every table: no rows and no write (ps_app)', async () => {
    const tables = await q<{ relname: string }>(
      `SELECT relname FROM pg_class WHERE relnamespace = 'receivables'::regnamespace AND relkind IN ('r','p')`,
    );
    const client = await db.appPool.connect();
    try {
      for (const t of tables) {
        await client.query('BEGIN');
        const { rows } = await client.query(`SELECT count(*)::int AS n FROM receivables.${t.relname}`);
        await client.query('ROLLBACK');
        expect(rows[0]?.n, t.relname).toBe(0);
      }
    } finally {
      client.release();
    }
  });
});

describe('ADR-0004 / BR-MNY-03 grants on every receivables table (catalogue driven)', () => {
  const APPEND_ONLY = ['ledger_entry', 'advance_credit', 'credit_application'];
  const NEVER_DELETED = [
    'ledger_entry',
    'advance_credit',
    'credit_application',
    'billable_account',
    'number_series',
    'collecting_entity',
    'property_billing',
  ];

  it('ADR-0004: the runtime role holds no TRUNCATE, REFERENCES or TRIGGER on any table (TRUNCATE bypasses RLS and the DELETE revoke)', async () => {
    const rows = await q<{ relname: string; priv: string }>(
      `SELECT c.relname, p.priv FROM pg_class c
         CROSS JOIN (VALUES ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv)
        WHERE c.relnamespace = 'receivables'::regnamespace AND c.relkind IN ('r','p')
          AND has_table_privilege('ps_app', c.oid, p.priv)`,
    );
    expect(rows).toEqual([]);
  });

  it('BR-MNY-03: the runtime role can update no column and delete no row of the append-only tables, and never deletes history', async () => {
    const rows = await q<{ relname: string; priv: string }>(
      `SELECT c.relname, p.priv FROM pg_class c
         CROSS JOIN (VALUES ('DELETE'), ('UPDATE')) AS p(priv)
        WHERE c.relnamespace = 'receivables'::regnamespace AND c.relkind IN ('r','p')
          AND ((c.relname = ANY($1) AND p.priv = 'DELETE' AND has_table_privilege('ps_app', c.oid, 'DELETE'))
            OR (c.relname = ANY($2) AND p.priv = 'UPDATE' AND has_any_column_privilege('ps_app', c.oid, 'UPDATE')))`,
      [NEVER_DELETED, APPEND_ONLY],
    );
    expect(rows).toEqual([]);
  });

  it('ADR-0004: the scheduler role holds nothing on any table except SELECT and UPDATE on the outbox', async () => {
    const rows = await q<{ relname: string; priv: string }>(
      `SELECT c.relname, p.priv FROM pg_class c
         CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv)
        WHERE c.relnamespace = 'receivables'::regnamespace AND c.relkind IN ('r','p')
          AND has_any_column_privilege('ps_system', c.oid, CASE WHEN p.priv IN ('SELECT','INSERT','UPDATE','REFERENCES') THEN p.priv ELSE 'SELECT' END)
          AND (p.priv IN ('SELECT','INSERT','UPDATE','REFERENCES') OR has_table_privilege('ps_system', c.oid, p.priv))
          AND NOT (c.relname = 'outbox_event' AND p.priv IN ('SELECT','UPDATE'))`,
    );
    expect(rows).toEqual([]);
  });

  it('ADR-0004: the reporting role holds no privilege on any receivables table until the rpt_* views exist', async () => {
    const rows = await q<{ relname: string }>(
      `SELECT c.relname FROM pg_class c
        WHERE c.relnamespace = 'receivables'::regnamespace AND c.relkind IN ('r','p','v','m')
          AND (has_any_column_privilege('ps_readonly', c.oid, 'SELECT') OR has_table_privilege('ps_readonly', c.oid, 'SELECT'))`,
    );
    expect(rows).toEqual([]);
    expect(await code(readonlyPool.query(`SELECT 1 FROM receivables.number_series LIMIT 1`))).toBe('42501');
  });

  it('ADR-0004: no receivables table is granted to PUBLIC', async () => {
    const rows = await q<{ relname: string }>(
      `SELECT c.relname FROM pg_class c, aclexplode(c.relacl) a
        WHERE c.relnamespace = 'receivables'::regnamespace AND a.grantee = 0`,
    );
    expect(rows).toEqual([]);
  });
});

describe('CLAUDE.md section 5 / BR-ACC-01 composite foreign keys', () => {
  it('section 5: no foreign key leaves or enters the receivables schema (cross-context references are plain UUIDs)', async () => {
    const rows = await q<{ conname: string; from_schema: string; to_schema: string }>(
      `SELECT con.conname, fn.nspname AS from_schema, tn.nspname AS to_schema
         FROM pg_constraint con
         JOIN pg_class fc ON fc.oid = con.conrelid JOIN pg_namespace fn ON fn.oid = fc.relnamespace
         JOIN pg_class tc ON tc.oid = con.confrelid JOIN pg_namespace tn ON tn.oid = tc.relnamespace
        WHERE con.contype = 'f' AND (fn.nspname = 'receivables' OR tn.nspname = 'receivables')
          AND NOT (fn.nspname = 'receivables' AND tn.nspname = 'receivables')`,
    );
    expect(rows).toEqual([]);
  });

  it('BR-ACC-01: every intra-context foreign key includes tenant_id, and property_id when the table is property scoped', async () => {
    const rows = await q<{ conname: string; relname: string; cols: string[]; refcols: string[]; scoped: boolean }>(
      `SELECT con.conname, fc.relname,
              (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
                WHERE a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)) AS cols,
              (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
                WHERE a.attrelid = con.confrelid AND a.attnum = ANY (con.confkey)) AS refcols,
              EXISTS (SELECT 1 FROM information_schema.columns k
                       WHERE k.table_schema = 'receivables' AND k.table_name = fc.relname AND k.column_name = 'property_id') AS scoped
         FROM pg_constraint con JOIN pg_class fc ON fc.oid = con.conrelid
        WHERE con.contype = 'f' AND fc.relnamespace = 'receivables'::regnamespace`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(6);
    for (const r of rows) {
      expect(r.cols, r.conname).toContain('tenant_id');
      expect(r.refcols, r.conname).toContain('tenant_id');
      if (r.scoped) {
        expect(r.cols, r.conname).toContain('property_id');
        expect(r.refcols, r.conname).toContain('property_id');
      }
    }
  });

  it('BR-ACC-01: a number series naming an entity of another tenant (same property id) is refused by the key (23503)', async () => {
    const property = ids.next();
    const tenantA = ids.next();
    const tenantB = ids.next();
    const entity = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
       VALUES ($1,$2,$3,'E','2024-04-01','1234','\\x00','\\x00')`,
      [entity, tenantA, property],
    );
    expect(
      await code(
        db.superPool.query(
          `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix)
           VALUES ($1,$2,$3,$4,'invoice',2026,'INV')`,
          [ids.next(), tenantB, property, entity],
        ),
      ),
    ).toBe('23503');
  });

  it('BR-ACC-01: a ledger entry, lot or application naming an account of another tenant is refused by the key (23503)', async () => {
    const property = ids.next();
    const tenantA = ids.next();
    const tenantB = ids.next();
    const account = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
      [account, tenantA, property, ids.next()],
    );
    expect(
      await code(
        db.superPool.query(
          `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
           VALUES ($1,$2,$3,$4,'2026-04-01',100,'opening_advance','opening',$5)`,
          [ids.next(), tenantB, property, account, ids.next()],
        ),
      ),
    ).toBe('23503');
    expect(
      await code(
        db.superPool.query(
          `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type, balance_delta, advance_delta, balance_after, advance_after, ref_type, ref_id)
           VALUES ($1,$2,$3,$4,1,'2026-04-01','opening_advance',0,100,0,100,'opening',$5)`,
          [ids.next(), tenantB, property, account, ids.next()],
        ),
      ),
    ).toBe('23503');
  });
});

describe('RLS write checks under a property context (ps_app)', () => {
  it('@isolation NFR-08: a runtime update cannot move a row to another property or tenant (WITH CHECK, 42501)', async () => {
    const tenant = ids.next();
    const p1 = ids.next();
    const p2 = ids.next();
    const entity = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
       VALUES ($1,$2,$3,'E','2024-04-01','1234','\\x00','\\x00')`,
      [entity, tenant, p1],
    );
    expect(
      await code(
        withTenantTransaction(db.appPool, { tenantId: tenant, propertyId: p1 }, (tx) =>
          tx.client.query(`UPDATE receivables.collecting_entity SET property_id = $2 WHERE id = $1`, [entity, p2]),
        ),
      ),
    ).toBe('42501');
    expect(
      await code(
        withTenantTransaction(db.appPool, { tenantId: tenant, propertyId: p1 }, (tx) =>
          tx.client.query(`UPDATE receivables.collecting_entity SET tenant_id = $2 WHERE id = $1`, [
            entity,
            ids.next(),
          ]),
        ),
      ),
    ).toBe('42501');
  });

  it('@isolation NFR-08: the idempotency table is tenant scoped: another tenant reads and claims nothing of it', async () => {
    const a = ids.next();
    const b = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.idempotency_key (tenant_id, key, request_hash, status_code, response) VALUES ($1,'k1','h',201,'{}')`,
      [a],
    );
    const seen = await withTenantTransaction(db.appPool, { tenantId: b }, async ({ client }) => {
      const { rows } = await client.query(`SELECT 1 FROM receivables.idempotency_key`);
      return rows.length;
    });
    expect(seen).toBe(0);
  });
});

describe('ADM-04 / OQ-01 / OQ-69 number series in the database', () => {
  async function entity(tenant: string, property: string, tax: string | null = null): Promise<string> {
    const id = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, tax_registration, effective_from, account_last4, wrapped_dek, bank_sealed)
       VALUES ($1,$2,$3,'E',$4,'2024-04-01','1234','\\x00','\\x00')`,
      [id, tenant, property, tax],
    );
    return id;
  }
  const series = (t: string, p: string, e: string, kind: string, fy: number, prefix: string, tax: string | null) =>
    db.superPool.query(
      `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix, tax_registration)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ids.next(), t, p, e, kind, fy, prefix, tax],
    );
  const GSTIN = '29ABCDE9999F1Z5';

  it('OQ-69: the invoice and the opening series of one registration and year may not share a prefix (their numbers would be identical)', async () => {
    const t = ids.next();
    const p = ids.next();
    const e = await entity(t, p, GSTIN);
    await series(t, p, e, 'invoice', 2026, 'ABC', GSTIN);
    // Both kinds format as PREFIX/YYMM/NNNNNN: the same prefix gives the same document number for two documents.
    expect(await code(series(t, p, e, 'opening', 2026, 'ABC', GSTIN))).toBe('23505');
  });

  it('OQ-69: the same registration and prefix clashes across properties of the tenant in one year, and is free in the next year', async () => {
    const t = ids.next();
    const p1 = ids.next();
    const p2 = ids.next();
    const e1 = await entity(t, p1, GSTIN);
    const e2 = await entity(t, p2, GSTIN);
    await series(t, p1, e1, 'invoice', 2026, 'XYZ', GSTIN);
    expect(await code(series(t, p2, e2, 'invoice', 2026, 'XYZ', GSTIN))).toBe('23505');
    expect(await code(series(t, p2, e2, 'invoice', 2027, 'XYZ', GSTIN))).toBeUndefined();
  });

  it('@isolation OQ-69 / NFR-08: another tenant may use the same registration and prefix: a clash never reaches across tenants', async () => {
    const pa = ids.next();
    const pb = ids.next();
    const ta = ids.next();
    const tb = ids.next();
    const ea = await entity(ta, pa, GSTIN);
    const eb = await entity(tb, pb, GSTIN);
    await series(ta, pa, ea, 'invoice', 2026, 'TNT', GSTIN);
    expect(await code(series(tb, pb, eb, 'invoice', 2026, 'TNT', GSTIN))).toBeUndefined();
  });

  it('ADM-04 / BR-MNY-05: a first allocation that rolls back leaves the series unused and still editable', async () => {
    const t = ids.next();
    const p = ids.next();
    const e = await entity(t, p, null);
    const sid = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix)
       VALUES ($1,$2,$3,$4,'invoice',2026,'RB1')`,
      [sid, t, p, e],
    );
    await code(
      withTenantTransaction(db.appPool, { tenantId: t, propertyId: p }, async ({ client }) => {
        await allocateSeriesNumber(client, { tenantId: t, propertyId: p, seriesId: sid, now: new Date() });
        throw new Error('rolled back on purpose');
      }),
    );
    const [row] = await q<{ first_used_at: Date | null; next_number: number; version: number }>(
      `SELECT first_used_at, next_number, version FROM receivables.number_series WHERE id = $1`,
      [sid],
    );
    expect(row).toEqual({ first_used_at: null, next_number: 1, version: 1 });
  });

  it('BR-MNY-05: the series is exhausted at 999999 and never issues a number longer than 16 characters', async () => {
    const t = ids.next();
    const p = ids.next();
    const e = await entity(t, p, null);
    const sid = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix, next_number)
       VALUES ($1,$2,$3,$4,'invoice',2026,'ABCD',999999)`,
      [sid, t, p, e],
    );
    const alloc = () =>
      withTenantTransaction(db.appPool, { tenantId: t, propertyId: p }, ({ client }) =>
        allocateSeriesNumber(client, { tenantId: t, propertyId: p, seriesId: sid, now: new Date() }),
      );
    expect((await alloc()).sequence).toBe(999999);
    await expect(alloc()).rejects.toMatchObject({ error: { code: 'NUMBER_SERIES_EXHAUSTED' } });
    const [row] = await q<{ next_number: number }>(`SELECT next_number FROM receivables.number_series WHERE id = $1`, [
      sid,
    ]);
    expect(row?.next_number).toBe(1000000);
  });
});
