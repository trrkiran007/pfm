import { createPool, UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/** The owner role (ps_migrator owns the receivables objects): its path reaches the triggers, not only the grants. */
const ownerUrl = () =>
  `postgres://ps_migrator:ps_migrator_local@${db.container.getHost()}:${db.container.getPort()}/propsquare`;

/**
 * I4 slice 7 persistence: statement exports (0036), the unit label snapshot (0037) and the invoice PDF key (0038), proved by
 * reading PostgreSQL back (CLAUDE.md sections 6, 7 and 8; BIL-07, BIL-13, BR-MNY-03, BR-ACC-01, ADR-0008).
 */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? 'unknown';
  }
};

interface Base {
  tenant: string;
  property: string;
  entity: string;
  series: string;
  account: string;
}

async function seedBase(): Promise<Base> {
  const b = {
    tenant: ids.next(),
    property: ids.next(),
    entity: ids.next(),
    series: ids.next(),
    account: ids.next(),
  };
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Synthetic Entity','2026-04-01','1234','\\x00','\\x00')`,
    [b.entity, b.tenant, b.property],
  );
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix)
     VALUES ($1,$2,$3,$4,'invoice',2026,'INV')`,
    [b.series, b.tenant, b.property, b.entity],
  );
  await db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
    [b.account, b.tenant, b.property, ids.next()],
  );
  return b;
}

/** A posted, unpaid invoice of 1,180.00 with an optional unit label (0037). */
async function insertInvoice(b: Base, unitLabel: string | null): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.invoice (id, tenant_id, property_id, account_id, number_series_id, sequence_no, number,
       financial_year, collecting_entity_id, entity_legal_name, entity_tax_registration, source, status, issue_date, due_date,
       subtotal_minor, tax_minor, round_off_minor, total_minor, amount_paid_minor, previous_balance_minor, unit_label, created_at, version)
     VALUES ($1,$2,$3,$4,$5,1,'INV/2627/000001',2026,$6,'Synthetic Entity',NULL,'ad_hoc','posted','2026-11-23','2026-12-08',
       100000,18000,0,118000,0,0,$7,now(),1)`,
    [id, b.tenant, b.property, b.account, b.series, b.entity, unitLabel],
  );
  return id;
}

const exportSql = `INSERT INTO receivables.statement_export
  (id, tenant_id, property_id, account_id, period_from, period_to, state, pdf_key, rendered_at, created_at, version)
  VALUES ($1,$2,$3,$4,'2026-04-01','2026-04-30',$5,$6,$7,now(),1)`;

const keyFor = (b: Base, id: string) => `receivables/${b.tenant}/${b.property}/statements/${id}.pdf`;

describe('BIL-13 statement exports are scoped, append-only and key-checked (migration 0036)', () => {
  it('BIL-13: Given an export of tenant A, When tenant B reads the exports, Then none is visible (RLS, fail closed)', async () => {
    const a = await seedBase();
    const id = ids.next();
    await db.superPool.query(exportSql, [id, a.tenant, a.property, a.account, 'requested', null, null]);
    const seen = await withTenantTransaction(db.appPool, { tenantId: ids.next() }, async ({ client }) => {
      const { rows } = await client.query(`SELECT id FROM receivables.statement_export`);
      return rows.length;
    });
    expect(seen).toBe(0);
  });

  it('BR-ACC-01: Given an export of property P1, When the same tenant reads it with property P2 in scope, Then it is not visible', async () => {
    const a = await seedBase();
    const id = ids.next();
    await db.superPool.query(exportSql, [id, a.tenant, a.property, a.account, 'requested', null, null]);
    const other = ids.next();
    const seen = await withTenantTransaction(
      db.appPool,
      { tenantId: a.tenant, propertyId: other },
      async ({ client }) => {
        const { rows } = await client.query(`SELECT id FROM receivables.statement_export`);
        return rows.length;
      },
    );
    expect(seen).toBe(0);
  });

  it('BR-MNY-03: Given an export, When the runtime role deletes it, Then the write is refused', async () => {
    const a = await seedBase();
    const id = ids.next();
    await db.superPool.query(exportSql, [id, a.tenant, a.property, a.account, 'requested', null, null]);
    const code = await codeOf(
      withTenantTransaction(db.appPool, { tenantId: a.tenant, propertyId: a.property }, (tx) =>
        tx.client.query(`DELETE FROM receivables.statement_export`),
      ),
    );
    expect(code).toBe('42501');
  });

  it('BR-MNY-03: Given an export, When the owner role (ps_migrator) deletes or truncates it, Then the trigger refuses it', async () => {
    const a = await seedBase();
    const id = ids.next();
    await db.superPool.query(exportSql, [id, a.tenant, a.property, a.account, 'requested', null, null]);
    const owner = createPool({ connectionString: ownerUrl(), max: 1, applicationName: 'propsquare-owner-test' });
    owner.on('error', () => undefined);
    try {
      // FORCE RLS applies to the owner too, so the delete runs inside the tenant and property context.
      expect(
        await codeOf(
          withTenantTransaction(owner, { tenantId: a.tenant, propertyId: a.property }, (tx) =>
            tx.client.query(`DELETE FROM receivables.statement_export WHERE id = $1`, [id]),
          ),
        ),
      ).toBe('23514');
      expect(await codeOf(owner.query(`TRUNCATE receivables.statement_export`))).toBe('42501');
    } finally {
      await owner.end();
    }
  });

  it('BIL-13: Given a rendered export, When it changes, Then the database refuses it (immutable)', async () => {
    const a = await seedBase();
    const id = ids.next();
    await db.superPool.query(exportSql, [id, a.tenant, a.property, a.account, 'rendered', keyFor(a, id), new Date()]);
    const code = await codeOf(
      withTenantTransaction(db.appPool, { tenantId: a.tenant, propertyId: a.property }, (tx) =>
        tx.client.query(`UPDATE receivables.statement_export SET version = version + 1 WHERE id = $1`, [id]),
      ),
    );
    expect(code).toBe('23514');
  });

  it('ADR-0008: a statement key names UUIDs only; a number-shaped key is refused', async () => {
    const a = await seedBase();
    const id = ids.next();
    const code = await codeOf(
      db.superPool.query(exportSql, [
        id,
        a.tenant,
        a.property,
        a.account,
        'rendered',
        'receivables/x/INV-2627-000001.pdf',
        new Date(),
      ]),
    );
    expect(code).toBe('23514');
  });

  it('BIL-13: a rendered state without a key, or a key without rendered state, is refused', async () => {
    const a = await seedBase();
    expect(
      await codeOf(
        db.superPool.query(exportSql, [ids.next(), a.tenant, a.property, a.account, 'rendered', null, null]),
      ),
    ).toBe('23514');
    expect(
      await codeOf(
        db.superPool.query(exportSql, [
          ids.next(),
          a.tenant,
          a.property,
          a.account,
          'requested',
          keyFor(a, ids.next()),
          null,
        ]),
      ),
    ).toBe('23514');
  });

  it('BR-ACC-01: an export of another property’s account is refused by the composite key', async () => {
    const a = await seedBase();
    const b = await seedBase();
    const code = await codeOf(
      db.superPool.query(exportSql, [ids.next(), a.tenant, b.property, a.account, 'requested', null, null]),
    );
    expect(code).toBe('23503');
  });

  it('BIL-13: the runtime role cannot read exports of the system role path (no ps_system grant)', async () => {
    const a = await seedBase();
    await db.superPool.query(exportSql, [ids.next(), a.tenant, a.property, a.account, 'requested', null, null]);
    const code = await codeOf(db.systemPool.query(`SELECT id FROM receivables.statement_export`));
    expect(code).toBe('42501');
  });
});

describe('BIL-07 invoice snapshot and PDF key (migrations 0037 and 0038)', () => {
  it('BR-BIL-03: a posted invoice keeps its unit label; a change after posting is refused (BR-MNY-03)', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b, 'Tower A / 101');
    const code = await codeOf(
      withTenantTransaction(db.appPool, { tenantId: b.tenant, propertyId: b.property }, (tx) =>
        tx.client.query(`UPDATE receivables.invoice SET unit_label = 'Renamed' WHERE id = $1`, [id]),
      ),
    );
    expect(code).toBe('23514');
  });

  it('BIL-07: the PDF key of an invoice is set once; a second key is refused, and the same key may be written again', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b, 'Tower A / 101');
    const key = `receivables/${b.tenant}/${b.property}/invoices/${id}.pdf`;
    const setKey = (k: string) =>
      withTenantTransaction(db.appPool, { tenantId: b.tenant, propertyId: b.property }, (tx) =>
        tx.client.query(`UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1`, [id, k]),
      );
    await setKey(key);
    await setKey(key);
    expect(await codeOf(setKey(`receivables/${b.tenant}/${b.property}/invoices/${ids.next()}.pdf`))).toBe('23514');
  });

  it('ADR-0008: a PDF key built from the invoice number is refused by the check', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b, null);
    const code = await codeOf(
      withTenantTransaction(db.appPool, { tenantId: b.tenant, propertyId: b.property }, (tx) =>
        tx.client.query(`UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1`, [
          id,
          `receivables/${b.tenant}/${b.property}/invoices/INV-2627-000001.pdf`,
        ]),
      ),
    );
    expect(code).toBe('23514');
  });
});
