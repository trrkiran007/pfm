import { UuidV7Generator, withTenantTransaction, type Pool } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/**
 * R-01 (I4 slice 6): the reconciliation findings table is append-only, tenant and property scoped, and keeps one row per
 * check of a day (ADR-0004, CLAUDE.md sections 6 and 7). Runs against PostgreSQL 16 with the real migrations.
 */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const scope = () => ({ tenant: ids.next(), property: ids.next() });

async function insertFinding(
  pool: Pool,
  s: { tenant: string; property: string },
  kind = 'balance_mismatch',
  sql = `INSERT INTO receivables.reconciliation_finding
           (id, tenant_id, property_id, check_date, kind, subject_kind, subject_id, expected, actual)
         VALUES ($1,$2,$3,'2026-11-24',$4,'billable_account',$5,'90','100')`,
): Promise<void> {
  await withTenantTransaction(pool, { tenantId: s.tenant, propertyId: s.property }, (tx) =>
    tx.client.query(sql, [ids.next(), s.tenant, s.property, kind, ids.next()]),
  );
}

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? 'unknown';
  }
};

describe('R-01 reconciliation findings are append-only and scoped (ADR-0004, CLAUDE.md section 7)', () => {
  it('R-01: Given a finding of tenant A, When tenant B reads the findings, Then none is visible (RLS, fail closed)', async () => {
    const a = scope();
    await insertFinding(db.appPool, a);
    const seen = await withTenantTransaction(db.appPool, { tenantId: ids.next() }, async ({ client }) => {
      const { rows } = await client.query(`SELECT id FROM receivables.reconciliation_finding`);
      return rows.length;
    });
    expect(seen).toBe(0);
  });

  it('R-01: Given a finding, When the runtime role updates or deletes it, Then the write is refused (append-only)', async () => {
    const s = scope();
    await insertFinding(db.appPool, s);
    const upd = await codeOf(
      withTenantTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, (tx) =>
        tx.client.query(`UPDATE receivables.reconciliation_finding SET expected = '0'`),
      ),
    );
    const del = await codeOf(
      withTenantTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, (tx) =>
        tx.client.query(`DELETE FROM receivables.reconciliation_finding`),
      ),
    );
    expect(upd).toBe('42501');
    expect(del).toBe('42501');
  });

  it('R-01: Given the same check of one day twice, When both are written with ON CONFLICT, Then one row exists', async () => {
    const s = scope();
    const subject = ids.next();
    const sql = `INSERT INTO receivables.reconciliation_finding
        (id, tenant_id, property_id, check_date, kind, subject_kind, subject_id, expected, actual)
      VALUES ($1,$2,$3,'2026-11-24','series_gap','number_series',$4,'3','absent')
      ON CONFLICT DO NOTHING`;
    for (let i = 0; i < 2; i++)
      await withTenantTransaction(db.appPool, { tenantId: s.tenant, propertyId: s.property }, (tx) =>
        tx.client.query(sql, [ids.next(), s.tenant, s.property, subject]),
      );
    const { rows } = await db.superPool.query(
      `SELECT count(*)::int AS n FROM receivables.reconciliation_finding WHERE tenant_id = $1 AND subject_id = $2`,
      [s.tenant, subject],
    );
    expect(rows[0].n).toBe(1);
  });

  it('R-01: Given a kind outside the stable list, When it is written, Then the database refuses it', async () => {
    const s = scope();
    const code = await codeOf(insertFinding(db.appPool, s, 'auto_corrected'));
    expect(code).toBe('23514');
  });

  it('R-01: Given the system role, When it reads the findings, Then it is refused (no ps_system grant)', async () => {
    const s = scope();
    await insertFinding(db.appPool, s);
    const code = await codeOf(
      db.systemPool.query(`SELECT id FROM receivables.reconciliation_finding`),
    );
    expect(code).toBe('42501');
  });
});
