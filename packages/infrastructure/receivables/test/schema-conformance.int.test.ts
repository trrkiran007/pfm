import { UuidV7Generator } from '@propsquare/platform';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as schema from '../src/schema';
import { startDb, type TestDb } from './support/db';

/**
 * BRD section 8 common columns on every receivables table, the Drizzle mapping of the tables the repositories write,
 * and the account of a credit application (ADR-0015: a lot is protected by its account's lock).
 */
let db: TestDb;
const ids = new UuidV7Generator();
beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const COMMON = ['id', 'tenant_id', 'created_at', 'updated_at', 'created_by', 'updated_by', 'deleted_at', 'version'];
const TABLES = [
  'collecting_entity',
  'property_billing',
  'billable_account',
  'ledger_entry',
  'number_series',
  'advance_credit',
  'credit_application',
];
const NEVER_DELETED = ['ledger_entry', 'number_series', 'advance_credit', 'credit_application'];

const columnsOf = async (table: string) =>
  (
    await db.superPool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'receivables' AND table_name = $1`,
      [table],
    )
  ).rows.map((r) => r.column_name);

describe('BRD section 8 common columns', () => {
  it.each(TABLES)('CLAUDE.md section 6: %s has every common column', async (table) => {
    expect(await columnsOf(table)).toEqual(expect.arrayContaining([...COMMON, 'property_id']));
  });

  it.each(NEVER_DELETED)('BR-ACC-04 / BR-MNY-03: %s refuses a soft delete as well', async (table) => {
    const { rows } = await db.superPool.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE contype = 'c' AND conrelid = ('receivables.' || $1)::regclass`,
      [table],
    );
    expect(rows.map((r) => r.def)).toContain('CHECK ((deleted_at IS NULL))');
  });

  it.each([schema.collectingEntity, schema.propertyBilling, schema.numberSeries])(
    'ADR-0004: the Drizzle mapping of a table the repositories write has exactly its columns (%#)',
    async (table) => {
      const mapped = Object.values(getTableColumns(table)).map((c) => c.name);
      expect(mapped.sort()).toEqual((await columnsOf(getTableName(table))).sort());
    },
  );
});

describe('ADR-0015 a credit application stays on the account of its lot', () => {
  async function accounts() {
    const [tenant, property, one, two, lot] = [ids.next(), ids.next(), ids.next(), ids.next(), ids.next()];
    for (const id of [one, two])
      await db.superPool.query(
        `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
        [id, tenant, property, ids.next()],
      );
    // M4: an application names an invoice of its own account; the invoice is a draft (enough for the key).
    const issuer = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
       VALUES ($1,$2,$3,'Synthetic Entity','2026-04-01','1234','\\x00','\\x00')`,
      [issuer, tenant, property],
    );
    const invoiceOn = async (account: string) => {
      const id = ids.next();
      await db.superPool.query(
        `INSERT INTO receivables.invoice (id, tenant_id, property_id, account_id, collecting_entity_id, entity_legal_name, source, status,
           subtotal_minor, tax_minor, round_off_minor, total_minor, amount_paid_minor, previous_balance_minor)
         VALUES ($1,$2,$3,$4,$5,'Synthetic Entity','ad_hoc','draft',0,0,0,0,0,0)`,
        [id, tenant, property, account, issuer],
      );
      return id;
    };
    await db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,'2026-04-01',100,'opening_advance','opening',$5)`,
      [lot, tenant, property, one, ids.next()],
    );
    const apply = async (id: string, account: string, ofLot: string, amount: number, reverses: string | null = null) =>
      db.superPool.query(
        `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, reverses_id, amount_minor)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, tenant, property, account, ofLot, await invoiceOn(account), reverses, amount],
      );
    return { tenant, property, one, two, lot, apply };
  }

  it('ADR-0015 / BR-MNY-04: credit of another account in the same property is refused (23503)', async () => {
    const x = await accounts();
    await expect(x.apply(ids.next(), x.two, x.lot, 10)).rejects.toMatchObject({ code: '23503' });
  });

  it('OQ-62: a reversal returns to the lot and account of what it reverses (23503 otherwise)', async () => {
    const x = await accounts();
    const applied = ids.next();
    await x.apply(applied, x.one, x.lot, 10);
    const otherLot = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,'2026-05-01',100,'opening_advance','opening',$5)`,
      [otherLot, x.tenant, x.property, x.one, ids.next()],
    );
    await expect(x.apply(ids.next(), x.one, otherLot, -10, applied)).rejects.toMatchObject({ code: '23503' });
    await expect(x.apply(ids.next(), x.one, x.lot, -10, applied)).resolves.toBeDefined();
  });
});
