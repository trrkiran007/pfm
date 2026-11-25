import { UuidV7Generator, withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/**
 * I4 slice 5 persistence (migration 0034), proved by reading PostgreSQL back as the runtime role. Runs and their items
 * are receivables tables: RLS on both (NFR-08), no DELETE (BR-ACC-04), same-property composite keys (ADR-0004), one live
 * recurring run per property and period (BR-BIL-01, OQ-03), a run's issue date and snapshot fixed at post (OQ-66), an item
 * never changed once it is decided, and a recurring invoice line carries its charge head snapshot (I4.md Schema).
 */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

interface Property {
  tenant: string;
  property: string;
  account: string;
  head: string;
  plan: string;
}

/** A tenant, a property, one billable account, one charge head and one fee plan, written as the superuser. */
async function seedProperty(): Promise<Property> {
  const p: Property = {
    tenant: ids.next(),
    property: ids.next(),
    account: ids.next(),
    head: ids.next(),
    plan: ids.next(),
  };
  await db.superPool.query(
    `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, ledger_code, allocation_priority)
     VALUES ($1,$2,$3,'Maintenance',1800,'9963','MAINT',1)`,
    [p.head, p.tenant, p.property],
  );
  await db.superPool.query(
    `INSERT INTO receivables.fee_plan (id, tenant_id, property_id, name, cycle) VALUES ($1,$2,$3,'Standard','monthly')`,
    [p.plan, p.tenant, p.property],
  );
  await db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
    [p.account, p.tenant, p.property, ids.next()],
  );
  return p;
}

const HASH = 'a'.repeat(64);

async function insertRun(p: { tenant: string; property: string }, over: Record<string, unknown> = {}): Promise<string> {
  const id = ids.next();
  const row = {
    kind: 'recurring',
    state: 'previewed',
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    cycle: 'monthly',
    issueDate: null,
    dueDate: null,
    batchSize: 100,
    snapshotHash: HASH,
    ...over,
  };
  await db.superPool.query(
    `INSERT INTO receivables.invoice_run (id, tenant_id, property_id, kind, state, period_start, period_end, cycle,
       issue_date, due_date, batch_size, snapshot_hash, created_by, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NULL,NULL)`,
    [
      id,
      p.tenant,
      p.property,
      row.kind,
      row.state,
      row.periodStart,
      row.periodEnd,
      row.cycle,
      row.issueDate,
      row.dueDate,
      row.batchSize,
      row.snapshotHash,
    ],
  );
  return id;
}

async function insertItem(p: Property, runId: string, over: Record<string, unknown> = {}): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.invoice_run_item (id, tenant_id, property_id, run_id, position, subject_kind, subject_id,
       account_id, state, code, warnings, fee_plan_id, fee_plan_version, snapshot, item_hash, total_minor)
     VALUES ($1,$2,$3,$4,$5,'unit',$6,$7,$8,$9,'{}',$10,1,'{}'::jsonb,$11,$12)`,
    [
      id,
      p.tenant,
      p.property,
      runId,
      over.position ?? 1,
      over.subjectId ?? ids.next(),
      over.accountId ?? p.account,
      over.state ?? 'ready',
      over.code ?? null,
      over.planId ?? p.plan,
      HASH,
      over.total ?? 118000,
    ],
  );
  return id;
}

/** A posted recurring invoice of one account for the run's period, written as the superuser. */
async function insertRecurringInvoice(p: Property, runId: string): Promise<string> {
  const invoiceId = ids.next();
  const seriesId = ids.next();
  const entityId = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Synthetic Entity','2026-04-01','1234','\\x00','\\x00')`,
    [entityId, p.tenant, p.property],
  );
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix)
     VALUES ($1,$2,$3,$4,'invoice',2026,'INV')`,
    [seriesId, p.tenant, p.property, entityId],
  );
  await db.superPool.query(
    `INSERT INTO receivables.invoice (id, tenant_id, property_id, account_id, number_series_id, sequence_no, number, financial_year,
       collecting_entity_id, entity_legal_name, source, status, issue_date, due_date, subtotal_minor, tax_minor, round_off_minor,
       total_minor, amount_paid_minor, previous_balance_minor, fee_plan_id, period_start, period_end, run_id)
     VALUES ($1,$2,$3,$4,$5,1,'INV/2627/000001',2026,$6,'Synthetic Entity','recurring','posted','2026-11-01','2026-11-16',
       100000,18000,0,118000,0,0,$7,'2026-11-01','2026-11-30',$8)`,
    [invoiceId, p.tenant, p.property, p.account, seriesId, entityId, p.plan, runId],
  );
  return invoiceId;
}

describe('BIL-05 invoice run schema (migration 0034)', () => {
  it('BR-BIL-01 / OQ-03: one live recurring run per property and period; a discarded one frees the period', async () => {
    const p = await seedProperty();
    const first = await insertRun(p);
    await expect(insertRun(p)).rejects.toMatchObject({ code: '23505' });
    await db.superPool.query(
      `UPDATE receivables.invoice_run SET state = 'discarded', version = version + 1 WHERE id = $1`,
      [first],
    );
    await expect(insertRun(p)).resolves.toBeTruthy();
  });

  it('BIL-08: ad-hoc runs have no period and do not conflict with each other', async () => {
    const p = await seedProperty();
    await insertRun(p, { kind: 'ad_hoc', periodStart: null, periodEnd: null, cycle: null });
    await expect(
      insertRun(p, { kind: 'ad_hoc', periodStart: null, periodEnd: null, cycle: null }),
    ).resolves.toBeTruthy();
  });

  it('OQ-66: the issue date is set only from posting on, and a posted run cannot change its date or snapshot', async () => {
    const p = await seedProperty();
    const run = await insertRun(p, { state: 'previewed' });
    await expect(
      db.superPool.query(`UPDATE receivables.invoice_run SET issue_date = '2026-11-01' WHERE id = $1`, [run]),
    ).rejects.toThrow();
    await db.superPool.query(
      `UPDATE receivables.invoice_run SET state = 'posting', issue_date = '2026-11-01', due_date = '2026-11-16' WHERE id = $1`,
      [run],
    );
    await expect(
      db.superPool.query(`UPDATE receivables.invoice_run SET issue_date = '2026-11-02' WHERE id = $1`, [run]),
    ).rejects.toThrow(/fixed/);
    await expect(
      db.superPool.query(`UPDATE receivables.invoice_run SET snapshot_hash = $2 WHERE id = $1`, [run, 'b'.repeat(64)]),
    ).rejects.toThrow(/fixed/);
  });

  it('BIL-05: a run cannot be deleted by the runtime role (BR-ACC-04)', async () => {
    const p = await seedProperty();
    const run = await insertRun(p);
    await expect(
      withRequestTransaction(db.appPool, { tenantId: p.tenant, propertyId: p.property }, ({ client }) =>
        client.query(`DELETE FROM receivables.invoice_run WHERE id = $1`, [run]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('NFR-08: RLS on invoice_run and invoice_run_item: another tenant sees no run and cannot insert one', async () => {
    const a = await seedProperty();
    const b = await seedProperty();
    const run = await insertRun(a);
    const seen = await withRequestTransaction(db.appPool, { tenantId: b.tenant, propertyId: null }, ({ client }) =>
      client.query(`SELECT id FROM receivables.invoice_run WHERE id = $1`, [run]),
    );
    expect(seen.rows).toHaveLength(0);
    await expect(
      withRequestTransaction(db.appPool, { tenantId: b.tenant, propertyId: b.property }, ({ client }) =>
        client.query(
          `INSERT INTO receivables.invoice_run (id, tenant_id, property_id, kind, state, batch_size, snapshot_hash)
           VALUES ($1,$2,$3,'ad_hoc','previewed',100,$4)`,
          [ids.next(), a.tenant, a.property, HASH],
        ),
      ),
    ).rejects.toThrow();
  });

  it('NFR-08: a run is invisible to another property of the same tenant (restrictive property policy)', async () => {
    const a = await seedProperty();
    const run = await insertRun(a);
    const otherProperty = ids.next();
    const seen = await withRequestTransaction(
      db.appPool,
      { tenantId: a.tenant, propertyId: otherProperty },
      ({ client }) => client.query(`SELECT id FROM receivables.invoice_run WHERE id = $1`, [run]),
    );
    expect(seen.rows).toHaveLength(0);
  });

  it('ADR-0004: the read-only role has no access to the run tables', async () => {
    const p = await seedProperty();
    await insertRun(p);
    const client = await db.superPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE ps_readonly');
      await expect(client.query(`SELECT 1 FROM receivables.invoice_run LIMIT 1`)).rejects.toMatchObject({
        code: '42501',
      });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('ADR-0015 same-property keys: an item cannot name a run of another property', async () => {
    const a = await seedProperty();
    const b = await seedProperty();
    const runOfA = await insertRun(a);
    await expect(
      db.superPool.query(
        `INSERT INTO receivables.invoice_run_item (id, tenant_id, property_id, run_id, position, subject_kind, subject_id,
           state, snapshot, item_hash, total_minor)
         VALUES ($1,$2,$3,$4,1,'unit',$5,'ready','{}'::jsonb,$6,0)`,
        [ids.next(), b.tenant, b.property, runOfA, ids.next(), HASH],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('ADR-0015 same-property keys: an invoice cannot name a run of another property', async () => {
    const a = await seedProperty();
    const b = await seedProperty();
    const runOfA = await insertRun(a);
    await expect(insertRecurringInvoice(b, runOfA)).rejects.toMatchObject({ code: '23503' });
  });

  it('BR-BIL-01: an item gets its billable account once, when its batch posts; a set account cannot change', async () => {
    const p = await seedProperty();
    const run = await insertRun(p, { state: 'posting', issueDate: '2026-11-01', dueDate: '2026-11-16' });
    const item = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.invoice_run_item (id, tenant_id, property_id, run_id, position, subject_kind, subject_id,
         state, snapshot, item_hash, total_minor)
       VALUES ($1,$2,$3,$4,1,'unit',$5,'ready','{}'::jsonb,$6,0)`,
      [item, p.tenant, p.property, run, ids.next(), HASH],
    );
    await db.superPool.query(`UPDATE receivables.invoice_run_item SET account_id = $2 WHERE id = $1`, [
      item,
      p.account,
    ]);
    await expect(
      db.superPool.query(`UPDATE receivables.invoice_run_item SET account_id = $2 WHERE id = $1`, [item, ids.next()]),
    ).rejects.toThrow(/fixed/);
  });

  it('BR-BIL-01: an item of a decided run is fixed: its total and its hash cannot change', async () => {
    const p = await seedProperty();
    const run = await insertRun(p, { state: 'posting', issueDate: '2026-11-01', dueDate: '2026-11-16' });
    const item = await insertItem(p, run);
    await expect(
      db.superPool.query(`UPDATE receivables.invoice_run_item SET total_minor = 1 WHERE id = $1`, [item]),
    ).rejects.toThrow(/fixed/);
    await db.superPool.query(`UPDATE receivables.invoice_run_item SET state = 'skipped' WHERE id = $1`, [item]);
    await expect(
      db.superPool.query(`UPDATE receivables.invoice_run_item SET state = 'ready' WHERE id = $1`, [item]),
    ).rejects.toThrow();
  });

  it('BR-BIL-01: a posted item names its invoice; an exception carries its code', async () => {
    const p = await seedProperty();
    const run = await insertRun(p);
    await expect(
      db.superPool.query(
        `INSERT INTO receivables.invoice_run_item (id, tenant_id, property_id, run_id, position, subject_kind, subject_id,
           state, snapshot, item_hash, total_minor)
         VALUES ($1,$2,$3,$4,2,'unit',$5,'posted','{}'::jsonb,$6,0)`,
        [ids.next(), p.tenant, p.property, run, ids.next(), HASH],
      ),
    ).rejects.toThrow();
    await expect(
      db.superPool.query(
        `INSERT INTO receivables.invoice_run_item (id, tenant_id, property_id, run_id, position, subject_kind, subject_id,
           state, code, snapshot, item_hash, total_minor)
         VALUES ($1,$2,$3,$4,3,'unit',$5,'exception',NULL,'{}'::jsonb,$6,0)`,
        [ids.next(), p.tenant, p.property, run, ids.next(), HASH],
      ),
    ).rejects.toThrow();
  });

  it('BIL-05: an invoice of a recurring run carries its line snapshot (charge head, priority, ledger code)', async () => {
    const p = await seedProperty();
    const run = await insertRun(p);
    const invoice = ids.next();
    const entity = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
       VALUES ($1,$2,$3,'Synthetic Entity','2026-04-01','1234','\\x00','\\x00')`,
      [entity, p.tenant, p.property],
    );
    await db.superPool.query(
      `INSERT INTO receivables.invoice (id, tenant_id, property_id, account_id, source, status, collecting_entity_id,
         entity_legal_name, subtotal_minor, tax_minor, round_off_minor, total_minor, amount_paid_minor, previous_balance_minor,
         fee_plan_id, period_start, period_end, run_id)
       VALUES ($1,$2,$3,$4,'recurring','draft',$5,'Synthetic Entity',0,0,0,0,0,0,$6,'2026-11-01','2026-11-30',$7)`,
      [invoice, p.tenant, p.property, p.account, entity, p.plan, run],
    );
    await expect(
      db.superPool.query(
        `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp,
           amount_minor, tax_minor, cgst_minor, sgst_minor)
         VALUES ($1,$2,$3,$4,1,'charge','Maintenance',1800,100000,18000,9000,9000)`,
        [ids.next(), p.tenant, p.property, invoice],
      ),
    ).rejects.toThrow(/snapshot|charge head/);
    await db.superPool.query(
      `INSERT INTO receivables.invoice_line (id, tenant_id, property_id, invoice_id, position, kind, description, tax_rate_bp,
         amount_minor, tax_minor, cgst_minor, sgst_minor, charge_head_id, allocation_priority, ledger_code)
       VALUES ($1,$2,$3,$4,1,'charge','Maintenance',1800,100000,18000,9000,9000,$5,1,'MAINT')`,
      [ids.next(), p.tenant, p.property, invoice, p.head],
    );
  });
});
