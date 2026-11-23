import { UuidV7Generator, withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/**
 * I4 slice 2 persistence (migration 0031), proved by reading PostgreSQL back. Every rule is a database rule here, not
 * an application check: number null iff draft (BR-MNY-05, BIL-09), totals (BR-MNY-02), immutability after posting
 * (BR-MNY-03), append-only lines, recurring uniqueness and overlap (BR-BIL-01, OQ-03, OQ-72), RLS (NFR-08), the
 * composite same-property keys and the read-only role (ADR-0015, ADR-0004).
 */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface Base {
  tenant: string;
  property: string;
  entity: string;
  series: string;
  account: string;
}

/** One tenant, property, collecting entity, invoice series and billable account, written as the superuser. */
async function seedBase(): Promise<Base> {
  const base = {
    tenant: ids.next(),
    property: ids.next(),
    entity: ids.next(),
    series: ids.next(),
    account: ids.next(),
  };
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Synthetic Entity','2026-04-01','1234','\\x00','\\x00')`,
    [base.entity, base.tenant, base.property],
  );
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix)
     VALUES ($1,$2,$3,$4,'invoice',2026,'INV')`,
    [base.series, base.tenant, base.property, base.entity],
  );
  await db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
    [base.account, base.tenant, base.property, ids.next()],
  );
  return base;
}

type Overrides = Record<string, unknown>;

/** A posted, unpaid ad-hoc invoice of 1,180.00 (1,000.00 + 18%), unless the overrides say otherwise. */
async function insertInvoice(b: Base, over: Overrides = {}): Promise<string> {
  const id = (over.id as string | undefined) ?? ids.next();
  const row = {
    id,
    tenant_id: b.tenant,
    property_id: b.property,
    account_id: b.account,
    number_series_id: b.series,
    sequence_no: 1,
    number: 'INV/2627/000001',
    financial_year: 2026,
    collecting_entity_id: b.entity,
    entity_legal_name: 'Synthetic Entity',
    entity_tax_registration: null,
    source: 'ad_hoc',
    fee_plan_id: null,
    period_start: null,
    period_end: null,
    status: 'posted',
    issue_date: '2026-11-23',
    due_date: '2026-12-08',
    subtotal_minor: '100000',
    tax_minor: '18000',
    round_off_minor: '0',
    total_minor: '118000',
    amount_paid_minor: '0',
    previous_balance_minor: '0',
    bill_to_member_id: null,
    bill_to_sealed: null,
    cancelled_at: null,
    cancel_reason: null,
    ...over,
  };
  const keys = Object.keys(row);
  await db.superPool.query(
    `INSERT INTO receivables.invoice (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`,
    keys.map((k) => (row as Record<string, unknown>)[k]),
  );
  return id;
}

/** M3: a line is written only while its invoice is a draft, as the posting transaction does. */
async function insertDraft(b: Base): Promise<string> {
  return insertInvoice(b, {
    status: 'draft',
    number: null,
    number_series_id: null,
    sequence_no: null,
    financial_year: null,
    issue_date: null,
    due_date: null,
  });
}

/** M3: the draft is promoted to posted with its number, as the posting transaction does after its lines. */
async function postDraft(b: Base, id: string): Promise<void> {
  await db.superPool.query(
    `UPDATE receivables.invoice SET status = 'posted', number_series_id = $2, sequence_no = 1,
            number = 'INV/2627/000001', financial_year = 2026, issue_date = '2026-11-23', due_date = '2026-12-08'
      WHERE id = $1`,
    [id, b.series],
  );
}

const insertFails = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as { message: string }).message;
  }
  return 'accepted';
};

describe('BR-MNY-05 / BIL-09 a number exists exactly when the invoice is not a draft', () => {
  it('BR-MNY-05: a draft invoice carrying a number is refused', async () => {
    const b = await seedBase();
    const msg = await insertFails(insertInvoice(b, { status: 'draft' }));
    expect(msg).toMatch(/invoice_number_iff_posted|check constraint/);
  });

  it('BR-MNY-05: a posted invoice without a number is refused', async () => {
    const b = await seedBase();
    const msg = await insertFails(
      insertInvoice(b, { number: null, number_series_id: null, sequence_no: null, financial_year: null }),
    );
    expect(msg).toMatch(/invoice_number_iff_posted|check constraint/);
  });

  it('BR-MNY-05: a number that is not PREFIX/YYYY/NNNNNN (at most 16 characters) is refused', async () => {
    const b = await seedBase();
    const msg = await insertFails(insertInvoice(b, { number: 'INV-2627-000001' }));
    expect(msg).toMatch(/invoice_number_format|check constraint/);
  });

  it('BR-MNY-05: a draft without a number is accepted (drafts have no number yet)', async () => {
    const b = await seedBase();
    await insertInvoice(b, {
      status: 'draft',
      number: null,
      number_series_id: null,
      sequence_no: null,
      financial_year: null,
      issue_date: null,
      due_date: null,
    });
    const { rows } = await db.superPool.query(
      `SELECT count(*)::int AS n FROM receivables.invoice WHERE property_id = $1`,
      [b.property],
    );
    expect(rows[0]?.n).toBe(1);
  });
});

describe('BR-MNY-02 totals and OQ-72 zero totals are database rules', () => {
  it('BR-MNY-02: total = subtotal + tax + round-off, or the row is refused', async () => {
    const b = await seedBase();
    const msg = await insertFails(insertInvoice(b, { total_minor: '118001' }));
    expect(msg).toMatch(/invoice_total_is_sum|check constraint/);
  });

  it('OQ-72: a posted zero-total invoice is refused', async () => {
    const b = await seedBase();
    const msg = await insertFails(
      insertInvoice(b, { subtotal_minor: '0', tax_minor: '0', round_off_minor: '0', total_minor: '0' }),
    );
    expect(msg).toMatch(/invoice_total_positive|check constraint/);
  });

  it('BR-MNY-01: money columns are bigint (paise), never a floating or numeric type', async () => {
    const { rows } = await db.superPool.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'receivables' AND table_name IN ('invoice', 'invoice_line')
          AND column_name LIKE '%\\_minor'`,
    );
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.filter((r) => r.data_type !== 'bigint')).toEqual([]);
  });

  it('BR-MNY-02: the amount paid is between zero and the total (OQ-71 settlement)', async () => {
    const b = await seedBase();
    const over = await insertFails(insertInvoice(b, { amount_paid_minor: '118001' }));
    expect(over).toMatch(/invoice_paid_within_total|check constraint/);
  });
});

describe('BR-MNY-03 / BIL-09 a posted invoice is immutable in substance', () => {
  it('BR-MNY-03: changing the total of a posted invoice is refused, and the row keeps its total', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b);
    const msg = await insertFails(
      db.superPool.query(
        `UPDATE receivables.invoice SET total_minor = 1, subtotal_minor = 1, tax_minor = 0 WHERE id = $1`,
        [id],
      ),
    );
    expect(msg).toMatch(/posted invoice is immutable/);
    const { rows } = await db.superPool.query<{ total_minor: bigint }>(
      `SELECT total_minor FROM receivables.invoice WHERE id = $1`,
      [id],
    );
    // The driver returns bigint columns as BigInt (BR-MNY-01), so the expectation is a bigint literal.
    expect(rows[0]?.total_minor).toBe(118000n);
  });

  it('BR-MNY-05: the number of a posted invoice is never changed', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b);
    const msg = await insertFails(
      db.superPool.query(`UPDATE receivables.invoice SET number = 'INV/2627/000009' WHERE id = $1`, [id]),
    );
    expect(msg).toMatch(/posted invoice is immutable/);
  });

  it('BIL-10: a posted invoice may be cancelled with a reason; the number stays', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b);
    await db.superPool.query(
      `UPDATE receivables.invoice SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'Raised in error', version = version + 1 WHERE id = $1`,
      [id],
    );
    const { rows } = await db.superPool.query<{ status: string; number: string }>(
      `SELECT status, number FROM receivables.invoice WHERE id = $1`,
      [id],
    );
    expect(rows[0]).toEqual({ status: 'cancelled', number: 'INV/2627/000001' });
  });

  it('BIL-09: a cancelled invoice never returns to an open state', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b, {
      status: 'cancelled',
      cancelled_at: new Date(),
      cancel_reason: 'Raised in error',
    });
    const msg = await insertFails(
      db.superPool.query(`UPDATE receivables.invoice SET status = 'posted', cancelled_at = NULL WHERE id = $1`, [id]),
    );
    expect(msg).toMatch(/cancelled is terminal|check constraint|immutable/);
  });

  it('BR-MNY-03: no role deletes an invoice, not even the owner', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b);
    const msg = await insertFails(db.superPool.query(`DELETE FROM receivables.invoice WHERE id = $1`, [id]));
    expect(msg).toMatch(/append-only|posted invoice is immutable|insufficient/);
    const runtime = await insertFails(
      withRequestTransaction(db.appPool, { tenantId: b.tenant, propertyId: b.property }, ({ client }) =>
        client.query(`DELETE FROM receivables.invoice WHERE id = $1`, [id]),
      ),
    );
    expect(runtime).toMatch(/permission denied|append-only|immutable/);
  });
});

describe('BR-MNY-03 invoice lines are append-only', () => {
  it('BR-MNY-03: an invoice line cannot be updated or deleted by any role', async () => {
    const b = await seedBase();
    const id = await insertDraft(b);
    const line = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor)
       VALUES ($1,$2,$3,$4,1,'charge','Maintenance',1800,100000,18000,9000,9000)`,
      [line, b.tenant, b.property, id],
    );
    await postDraft(b, id);
    const update = await insertFails(
      db.superPool.query(`UPDATE receivables.invoice_line SET amount_minor = 1 WHERE id = $1`, [line]),
    );
    expect(update).toMatch(/append-only|insufficient|permission denied/);
    const del = await insertFails(db.superPool.query(`DELETE FROM receivables.invoice_line WHERE id = $1`, [line]));
    expect(del).toMatch(/append-only|insufficient|permission denied/);
  });

  it('BIL-07: a round-off line is untaxed and may be negative; a charge line must be positive', async () => {
    const b = await seedBase();
    const id = await insertDraft(b);
    const negativeCharge = await insertFails(
      db.superPool.query(
        `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor)
         VALUES ($1,$2,$3,$4,1,'charge','Bad',0,-5,0,0,0)`,
        [ids.next(), b.tenant, b.property, id],
      ),
    );
    expect(negativeCharge).toMatch(/invoice_line_shape|check constraint/);
    await db.superPool.query(
      `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor)
       VALUES ($1,$2,$3,$4,2,'round_off','Rounding',0,-40,0,0,0)`,
      [ids.next(), b.tenant, b.property, id],
    );
    const { rows } = await db.superPool.query(
      `SELECT count(*)::int AS n FROM receivables.invoice_line WHERE invoice_id = $1`,
      [id],
    );
    expect(rows[0]?.n).toBe(1);
    await postDraft(b, id);
  });
});

describe('BR-BIL-01 / OQ-03 / OQ-72 recurring invoices: one per account, plan and period; no overlap', () => {
  const plan = () => ids.next();

  it('BR-BIL-01: a second non-cancelled recurring invoice for the same account, plan and period is refused', async () => {
    const b = await seedBase();
    const p = plan();
    const rec = {
      source: 'recurring',
      fee_plan_id: p,
      period_start: '2026-04-01',
      period_end: '2026-04-30',
      sequence_no: 1,
      number: 'INV/2627/000001',
    };
    await insertInvoice(b, rec);
    const msg = await insertFails(insertInvoice(b, { ...rec, sequence_no: 2, number: 'INV/2627/000002' }));
    // Both the unique index and the overlap exclusion guard the same period; PostgreSQL may report either.
    expect(msg).toMatch(/invoice_recurring_once|invoice_recurring_no_overlap|duplicate key|conflicting key/);
  });

  it('OQ-03: a cancelled recurring invoice may be regenerated for the same period', async () => {
    const b = await seedBase();
    const p = plan();
    const rec = { source: 'recurring', fee_plan_id: p, period_start: '2026-04-01', period_end: '2026-04-30' };
    await insertInvoice(b, {
      ...rec,
      status: 'cancelled',
      cancelled_at: new Date(),
      cancel_reason: 'Duplicate',
      sequence_no: 1,
      number: 'INV/2627/000001',
    });
    await insertInvoice(b, { ...rec, sequence_no: 2, number: 'INV/2627/000002' });
    const { rows } = await db.superPool.query(
      `SELECT count(*)::int AS n FROM receivables.invoice WHERE account_id = $1`,
      [b.account],
    );
    expect(rows[0]?.n).toBe(2);
  });

  it('OQ-72: overlapping recurring periods of one account are refused by the exclusion constraint', async () => {
    const b = await seedBase();
    await insertInvoice(b, {
      source: 'recurring',
      fee_plan_id: plan(),
      period_start: '2026-04-01',
      period_end: '2026-04-30',
      sequence_no: 1,
      number: 'INV/2627/000001',
    });
    const msg = await insertFails(
      insertInvoice(b, {
        source: 'recurring',
        fee_plan_id: plan(),
        period_start: '2026-04-15',
        period_end: '2026-05-15',
        sequence_no: 2,
        number: 'INV/2627/000002',
      }),
    );
    expect(msg).toMatch(/invoice_recurring_no_overlap|conflicting key|exclusion/);
  });

  it('OQ-72: adjacent recurring periods do not overlap', async () => {
    const b = await seedBase();
    await insertInvoice(b, {
      source: 'recurring',
      fee_plan_id: plan(),
      period_start: '2026-04-01',
      period_end: '2026-04-30',
      sequence_no: 1,
      number: 'INV/2627/000001',
    });
    await insertInvoice(b, {
      source: 'recurring',
      fee_plan_id: plan(),
      period_start: '2026-05-01',
      period_end: '2026-05-31',
      sequence_no: 2,
      number: 'INV/2627/000002',
    });
    const { rows } = await db.superPool.query(
      `SELECT count(*)::int AS n FROM receivables.invoice WHERE account_id = $1`,
      [b.account],
    );
    expect(rows[0]?.n).toBe(2);
  });

  it('BR-BIL-01: a recurring invoice must name its period', async () => {
    const b = await seedBase();
    const msg = await insertFails(
      insertInvoice(b, { source: 'recurring', fee_plan_id: plan(), period_start: null, period_end: null }),
    );
    expect(msg).toMatch(/invoice_recurring_has_period|check constraint/);
  });
});

describe('NFR-08 / ADR-0004 tenant and property isolation of invoices', () => {
  it('NFR-08 @isolation: a runtime session sees only its own tenant invoices (RLS, fail closed without a tenant)', async () => {
    const mine = await seedBase();
    const other = await seedBase();
    await insertInvoice(mine);
    await insertInvoice(other);
    const seen = await withRequestTransaction(
      db.appPool,
      { tenantId: mine.tenant, propertyId: mine.property },
      ({ client }) => client.query<{ tenant_id: string }>(`SELECT tenant_id FROM receivables.invoice`),
    );
    expect(seen.rows.map((r) => r.tenant_id)).toEqual([mine.tenant]);
    const none = await withRequestTransaction(db.appPool, { tenantId: null, propertyId: null }, ({ client }) =>
      client.query(`SELECT 1 FROM receivables.invoice`),
    );
    expect(none.rows).toEqual([]);
  });

  it('NFR-08 @isolation: an invoice line of another property is not visible under this property (RLS on lines)', async () => {
    const mine = await seedBase();
    const sibling = { ...mine, property: ids.next() };
    const id = await insertDraft(mine);
    await db.superPool.query(
      `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor)
       VALUES ($1,$2,$3,$4,1,'charge','Maintenance',0,100000,0,0,0)`,
      [ids.next(), mine.tenant, mine.property, id],
    );
    await postDraft(mine, id);
    const seen = await withRequestTransaction(
      db.appPool,
      { tenantId: sibling.tenant, propertyId: sibling.property },
      ({ client }) => client.query(`SELECT id FROM receivables.invoice_line`),
    );
    expect(seen.rows).toEqual([]);
  });
});

describe('ADR-0015 / ps_readonly and ps_system have no access to invoices', () => {
  it('BIL-07: the invoice and invoice line tables exist (migration 0031), so the grant checks below are not vacuous', async () => {
    const { rows } = await db.superPool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'receivables' AND table_name IN ('invoice', 'invoice_line') ORDER BY table_name`,
    );
    expect(rows.map((r) => r.table_name)).toEqual(['invoice', 'invoice_line']);
  });

  it('ADR-0015: the reporting role has no privilege on invoice or invoice_line (explicit revoke)', async () => {
    const { rows } = await db.superPool.query<{ table_name: string; privilege_type: string }>(
      `SELECT table_name, privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'ps_readonly' AND table_schema = 'receivables' AND table_name IN ('invoice', 'invoice_line')`,
    );
    expect(rows).toEqual([]);
  });

  it('CLAUDE.md section 5: the system role has no privilege on invoices (scheduler fans out only)', async () => {
    const { rows } = await db.superPool.query<{ privilege_type: string }>(
      `SELECT privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'ps_system' AND table_schema = 'receivables' AND table_name IN ('invoice', 'invoice_line')`,
    );
    expect(rows).toEqual([]);
  });
});

describe('M3 / M4 / m8 the database names its own guards (exact trigger or constraint, read back from PostgreSQL)', () => {
  const asRuntime = (b: Base, text: string, params: unknown[]) =>
    withRequestTransaction(db.appPool, { tenantId: b.tenant, propertyId: b.property }, ({ client }) =>
      client.query(text, params),
    );

  it('M3 invoice_line_parent_draft: the runtime role cannot add a line to a posted invoice (trigger message)', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b);
    const msg = await insertFails(
      asRuntime(
        b,
        `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor)
         VALUES ($1,$2,$3,$4,9,'charge','Smuggled',0,5000,0,0,0)`,
        [ids.next(), b.tenant, b.property, id],
      ),
    );
    expect(msg, 'a posted invoice takes no line (invoice_line_parent_draft)').toMatch(
      /lines are fixed with their invoice/,
    );
  });

  it('M3 invoice_line_parent_draft: a line is refused on a cancelled invoice as well (trigger message)', async () => {
    const b = await seedBase();
    const id = await insertInvoice(b, {
      status: 'cancelled',
      cancelled_at: new Date().toISOString(),
      cancel_reason: 'Original reason',
    });
    const msg = await insertFails(
      asRuntime(
        b,
        `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor)
         VALUES ($1,$2,$3,$4,9,'charge','Smuggled',0,5000,0,0,0)`,
        [ids.next(), b.tenant, b.property, id],
      ),
    );
    expect(msg).toMatch(/lines are fixed with their invoice/);
  });

  it.each([
    [`cancel_reason = 'Rewritten'`, 'cancel_reason'],
    [`cancelled_at = now() - interval '30 days'`, 'cancelled_at'],
    [`version = version + 1`, 'version'],
    [`updated_at = now() + interval '1 day'`, 'updated_at'],
  ])('BIL-09 invoice_guard: a cancelled invoice is fixed column by column (%s)', async (set, column) => {
    const b = await seedBase();
    const id = await insertInvoice(b, {
      status: 'cancelled',
      cancelled_at: new Date().toISOString(),
      cancel_reason: 'Original reason',
    });
    const msg = await insertFails(asRuntime(b, `UPDATE receivables.invoice SET ${set} WHERE id = $1`, [id]));
    expect(msg, `${column} of a cancelled invoice is fixed (invoice_guard)`).toMatch(/cancelled is terminal|immutable/);
  });

  it('M3 invoice_cancelled_unpaid: a cancelled invoice with a payment is refused by that CHECK constraint by name', async () => {
    const b = await seedBase();
    const msg = await insertFails(
      insertInvoice(b, {
        status: 'cancelled',
        cancelled_at: new Date().toISOString(),
        cancel_reason: 'Original reason',
        amount_paid_minor: '1',
      }),
    );
    expect(msg).toMatch(/invoice_cancelled_unpaid/);
  });

  it('M4 credit_application_invoice_same_account: an application names an invoice of its own account only (named foreign key)', async () => {
    const b = await seedBase();
    const other = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
      [other, b.tenant, b.property, ids.next()],
    );
    const lot = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,'2026-04-01',100,'opening_advance','opening',$5)`,
      [lot, b.tenant, b.property, other, ids.next()],
    );
    const invoiceOfBase = await insertDraft(b);
    const msg = await insertFails(
      db.superPool.query(
        `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, amount_minor)
         VALUES ($1,$2,$3,$4,$5,$6,10)`,
        [ids.next(), b.tenant, b.property, other, lot, invoiceOfBase],
      ),
    );
    expect(msg).toMatch(/credit_application_invoice_same_account/);
  });

  it('m8: the redundant invoice_property_idx is gone; the unique key covers the lookup', async () => {
    const { rows } = await db.superPool.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'receivables' AND tablename = 'invoice' AND indexname = 'invoice_property_idx'`,
    );
    expect(rows).toEqual([]);
  });
});
