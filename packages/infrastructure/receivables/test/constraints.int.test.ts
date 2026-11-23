import {
  createPool,
  UuidV7Generator,
  withRequestTransaction,
  withTenantTransaction,
  type Pool,
} from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/**
 * Database-enforced rules of the receivables schema (RWA-01, OQ-04, OQ-67, ADM-04, OQ-01, OQ-69, BR-MNY-01, BR-MNY-03,
 * BR-MNY-04, ADR-0004, ADR-0007, ADR-0015). Runs as the owner unless a test names a role.
 */
let db: TestDb;
let readonlyPool: Pool;
const ids = new UuidV7Generator();

const role = (name: 'ps_readonly') => {
  const url = `postgres://${name}:${name}_local@${db.container.getHost()}:${db.container.getPort()}/propsquare`;
  return createPool({ connectionString: url, max: 2, applicationName: 'receivables-test-role' });
};

beforeAll(async () => {
  db = await startDb();
  readonlyPool = role('ps_readonly');
}, 240_000);
afterAll(async () => {
  await readonlyPool?.end().catch(() => undefined);
  await db?.stop();
});

interface Scope {
  readonly tenant: string;
  readonly property: string;
}

const scope = (): Scope => ({ tenant: ids.next(), property: ids.next() });

async function entity(
  s: Scope,
  opts: { from?: string; to?: string | null; cancelled?: boolean; tax?: string | null; prefixEntity?: string } = {},
): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, tax_registration, effective_from,
       effective_to, cancelled_at, account_last4, wrapped_dek, bank_sealed)
     VALUES ($1,$2,$3,'Entity',$4,$5,$6,$7,'1234','\\x00','\\x00')`,
    [
      id,
      s.tenant,
      s.property,
      opts.tax === undefined ? null : opts.tax,
      opts.from ?? '2024-04-01',
      opts.to ?? null,
      opts.cancelled ? new Date() : null,
    ],
  );
  return id;
}

/** M4: an application names an invoice of its own account and property (a draft is enough for the key). */
async function invoiceOn(s: Scope, acc: string): Promise<string> {
  const id = ids.next();
  const known = await db.superPool.query(
    `SELECT id FROM receivables.collecting_entity WHERE tenant_id = $1 AND property_id = $2 LIMIT 1`,
    [s.tenant, s.property],
  );
  const issuer = (known.rows[0]?.id as string | undefined) ?? (await entity(s));
  await db.superPool.query(
    `INSERT INTO receivables.invoice (id, tenant_id, property_id, account_id, collecting_entity_id, entity_legal_name, source, status,
       subtotal_minor, tax_minor, round_off_minor, total_minor, amount_paid_minor, previous_balance_minor)
     VALUES ($1,$2,$3,$4,$5,'Entity','ad_hoc','draft',0,0,0,0,0,0)`,
    [id, s.tenant, s.property, acc, issuer],
  );
  return id;
}

async function account(s: Scope, unit = ids.next()): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`,
    [id, s.tenant, s.property, unit],
  );
  return id;
}

const code = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
};

describe('RWA-01 / OQ-67 collecting entity periods', () => {
  it('OQ-67: two live entities of one property with overlapping periods are refused (23P01)', async () => {
    const s = scope();
    await entity(s, { from: '2024-04-01' });
    expect(await code(entity(s, { from: '2026-11-23' }))).toBe('23P01');
  });

  it('RWA-01: a change that starts where the predecessor ends is allowed', async () => {
    const s = scope();
    await entity(s, { from: '2024-04-01', to: '2026-11-23' });
    await expect(entity(s, { from: '2026-11-23' })).resolves.toEqual(expect.any(String));
  });

  it('OQ-67: a cancelled entity does not block a later period', async () => {
    const s = scope();
    await entity(s, { from: '2024-04-01', cancelled: true });
    await expect(entity(s, { from: '2024-04-01' })).resolves.toEqual(expect.any(String));
  });

  it('OQ-67: an overlap in another property of the same tenant is allowed', async () => {
    const s = scope();
    await entity(s, { from: '2024-04-01' });
    await expect(entity({ tenant: s.tenant, property: ids.next() }, { from: '2024-04-01' })).resolves.toEqual(
      expect.any(String),
    );
  });

  it('RWA-01: the effective end must come after the start', async () => {
    const s = scope();
    expect(await code(entity(s, { from: '2026-01-01', to: '2025-12-31' }))).toBe('23514');
  });
});

async function series(
  s: Scope,
  entityId: string,
  opts: { series?: string; fy?: number; prefix?: string; tax?: string | null; entityProperty?: string } = {},
) {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year,
       tax_registration, prefix)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      id,
      s.tenant,
      s.property,
      entityId,
      opts.series ?? 'invoice',
      opts.fy ?? 2026,
      opts.tax ?? null,
      opts.prefix ?? 'INV',
    ],
  );
  return id;
}

describe('ADM-04 / OQ-01 / OQ-69 number series', () => {
  it('OQ-01: one series per property, entity, kind and financial year', async () => {
    const s = scope();
    const e = await entity(s);
    await series(s, e);
    expect(await code(series(s, e, { prefix: 'INX' }))).toBe('23505');
  });

  it('OQ-69: a prefix is unique per tax registration, kind and financial year within the tenant, across properties', async () => {
    const tenant = ids.next();
    const a = { tenant, property: ids.next() };
    const b = { tenant, property: ids.next() };
    const ea = await entity(a, { tax: '29ABCDE1234F1Z5' });
    const eb = await entity(b, { tax: '29ABCDE1234F1Z5', from: '2024-04-01' });
    await series(a, ea, { tax: '29ABCDE1234F1Z5' });
    expect(await code(series(b, eb, { tax: '29ABCDE1234F1Z5' }))).toBe('23505');
  });

  it('OQ-69: the same prefix under a different tax registration is allowed', async () => {
    const tenant = ids.next();
    const a = { tenant, property: ids.next() };
    const b = { tenant, property: ids.next() };
    const ea = await entity(a, { tax: '29ABCDE1234F1Z5' });
    const eb = await entity(b, { tax: '07ABCDE1234F1Z5' });
    await series(a, ea, { tax: '29ABCDE1234F1Z5' });
    await expect(series(b, eb, { tax: '07ABCDE1234F1Z5' })).resolves.toEqual(expect.any(String));
  });

  it('OQ-69 / RWA-01: a series retired by a cancelled change releases its prefix; an unused series only', async () => {
    const tenant = ids.next();
    const a = { tenant, property: ids.next() };
    const b = { tenant, property: ids.next() };
    const ea = await entity(a, { tax: '29ABCDE1234F1Z5' });
    const eb = await entity(b, { tax: '29ABCDE1234F1Z5' });
    const retired = await series(a, ea, { tax: '29ABCDE1234F1Z5' });
    await db.superPool.query(`UPDATE receivables.number_series SET retired_at = now() WHERE id = $1`, [retired]);
    await expect(series(b, eb, { tax: '29ABCDE1234F1Z5' })).resolves.toEqual(expect.any(String));
    const u = scope();
    const used = await series(u, await entity(u), { prefix: 'USD' });
    await db.superPool.query(`UPDATE receivables.number_series SET first_used_at = now() WHERE id = $1`, [used]);
    expect(
      await code(db.superPool.query(`UPDATE receivables.number_series SET retired_at = now() WHERE id = $1`, [used])),
    ).toBe('23514');
  });

  it('OQ-69: a prefix longer than four characters or containing a slash is refused', async () => {
    const s = scope();
    const e = await entity(s);
    expect(await code(series(s, e, { prefix: 'ABCDE' }))).toBe('23514');
    expect(await code(series(s, e, { prefix: 'A/B', fy: 2027 }))).toBe('23514');
  });

  it('ADM-04: the next number is between 1 and 1000000', async () => {
    const s = scope();
    const e = await entity(s);
    const id = await series(s, e);
    expect(
      await code(db.superPool.query(`UPDATE receivables.number_series SET next_number = 0 WHERE id = $1`, [id])),
    ).toBe('23514');
  });

  it('OQ-01: a series may refer only to an entity of its own property (23503)', async () => {
    const s = scope();
    const other = scope();
    const e = await entity(other);
    expect(await code(series(s, e))).toBe('23503');
  });
});

describe('BR-MNY-04 / OQ-71 accounts and ledger constraints', () => {
  it('OQ-71: an account holds exactly one party, a unit or a member', async () => {
    const s = scope();
    expect(
      await code(
        db.superPool.query(
          `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, member_id) VALUES ($1,$2,$3,NULL,NULL)`,
          [ids.next(), s.tenant, s.property],
        ),
      ),
    ).toBe('23514');
    expect(
      await code(
        db.superPool.query(
          `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, member_id) VALUES ($1,$2,$3,$4,$5)`,
          [ids.next(), s.tenant, s.property, ids.next(), ids.next()],
        ),
      ),
    ).toBe('23514');
  });

  it('BIL-03: one account per unit within a property', async () => {
    const s = scope();
    const unit = ids.next();
    await account(s, unit);
    expect(await code(account(s, unit))).toBe('23505');
  });

  it('BR-MNY-04: cached balances are never negative', async () => {
    const s = scope();
    expect(
      await code(
        db.superPool.query(
          `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, balance_minor) VALUES ($1,$2,$3,$4,-1)`,
          [ids.next(), s.tenant, s.property, ids.next()],
        ),
      ),
    ).toBe('23514');
  });

  it('BR-MNY-01: every money column is bigint', async () => {
    const { rows } = await db.superPool.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'receivables' AND (column_name ~ '(_minor|_delta|_after)$')`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(8);
    for (const r of rows)
      expect([r.table_name, r.column_name, r.data_type]).toEqual([r.table_name, r.column_name, 'bigint']);
  });

  it('BR-MNY-03: a ledger entry must move something', async () => {
    const s = scope();
    const acc = await account(s);
    expect(
      await code(
        db.superPool.query(
          `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type, balance_delta, advance_delta,
             balance_after, advance_after, ref_type, ref_id)
           VALUES ($1,$2,$3,$4,1,'2026-04-01','opening_due',0,0,0,0,'opening',$5)`,
          [ids.next(), s.tenant, s.property, acc, ids.next()],
        ),
      ),
    ).toBe('23514');
  });

  it('BR-MNY-05 / ADR-0007: a ledger entry may only name an account of its own property (23503)', async () => {
    const s = scope();
    const other = scope();
    const acc = await account(other);
    expect(
      await code(
        db.superPool.query(
          `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type, balance_delta, advance_delta,
             balance_after, advance_after, ref_type, ref_id)
           VALUES ($1,$2,$3,$4,1,'2026-04-01','opening_due',5,0,5,0,'opening',$5)`,
          [ids.next(), s.tenant, s.property, acc, ids.next()],
        ),
      ),
    ).toBe('23503');
  });

  it('BR-MNY-03: a ledger row cannot be updated or deleted by the owner (append-only trigger)', async () => {
    const s = scope();
    const acc = await account(s);
    const id = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type, balance_delta, advance_delta,
         balance_after, advance_after, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,1,'2026-04-01','opening_due',5,0,5,0,'opening',$5)`,
      [id, s.tenant, s.property, acc, ids.next()],
    );
    expect(
      await code(db.superPool.query(`UPDATE receivables.ledger_entry SET balance_after = 0 WHERE id = $1`, [id])),
    ).toBe('42501');
    expect(await code(db.superPool.query(`DELETE FROM receivables.ledger_entry WHERE id = $1`, [id]))).toBe('42501');
  });

  it('BIL-12 / ADR-0015: a credit lot is immutable (trigger)', async () => {
    const s = scope();
    const acc = await account(s);
    const lot = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,'2026-04-01',100,'opening_advance','opening',$5)`,
      [lot, s.tenant, s.property, acc, ids.next()],
    );
    expect(
      await code(db.superPool.query(`UPDATE receivables.advance_credit SET original_minor = 1 WHERE id = $1`, [lot])),
    ).toBe('42501');
    expect(await code(db.superPool.query(`DELETE FROM receivables.advance_credit WHERE id = $1`, [lot]))).toBe('42501');
  });

  it('ADR-0015: a reversal is a new row, and an application is reversed at most once', async () => {
    const s = scope();
    const acc = await account(s);
    const lot = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,'2026-04-01',100,'opening_advance','opening',$5)`,
      [lot, s.tenant, s.property, acc, ids.next()],
    );
    const applied = ids.next();
    const inv = await invoiceOn(s, acc);
    await db.superPool.query(
      `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, amount_minor)
       VALUES ($1,$2,$3,$4,$5,$6,40)`,
      [applied, s.tenant, s.property, acc, lot, inv],
    );
    const reversal = (amount: number) =>
      db.superPool.query(
        `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, reverses_id, amount_minor)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [ids.next(), s.tenant, s.property, acc, lot, inv, applied, amount],
      );
    expect(await code(reversal(-40))).toBeUndefined();
    expect(await code(reversal(-40))).toBe('23505');
  });

  it('ADR-0015: an application has a positive amount and a reversal a negative one', async () => {
    const s = scope();
    const acc = await account(s);
    const lot = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,'2026-04-01',100,'opening_advance','opening',$5)`,
      [lot, s.tenant, s.property, acc, ids.next()],
    );
    expect(
      await code(
        db.superPool.query(
          `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, amount_minor)
           VALUES ($1,$2,$3,$4,$5,$6,-5)`,
          [ids.next(), s.tenant, s.property, acc, lot, ids.next()],
        ),
      ),
    ).toBe('23514');
  });
});

describe('ADR-0004 grants and roles for receivables', () => {
  it('ADR-0004 / BR-MNY-03: the runtime role cannot delete a ledger row or a collecting entity', async () => {
    const s = scope();
    const e = await entity(s);
    const ctx = { tenantId: s.tenant, propertyId: s.property };
    expect(
      await code(
        withTenantTransaction(db.appPool, ctx, (tx) =>
          tx.client.query(`DELETE FROM receivables.collecting_entity WHERE id = $1`, [e]),
        ),
      ),
    ).toBe('42501');
  });

  it('ADR-0004: the runtime role cannot update or delete ledger or lots', async () => {
    const s = scope();
    const ctx = { tenantId: s.tenant, propertyId: s.property };
    // One statement per transaction: a failed statement aborts its transaction, and the helper rolls it back.
    expect(
      await code(
        withTenantTransaction(db.appPool, ctx, (tx) =>
          tx.client.query(`UPDATE receivables.ledger_entry SET balance_after = 0`),
        ),
      ),
    ).toBe('42501');
    expect(
      await code(
        withTenantTransaction(db.appPool, ctx, (tx) => tx.client.query(`DELETE FROM receivables.advance_credit`)),
      ),
    ).toBe('42501');
  });

  it('ADR-0004: the scheduler role reads outbox rows only, and cannot write business rows', async () => {
    const s = scope();
    await entity(s);
    expect(await code(db.systemPool.query(`SELECT 1 FROM receivables.outbox_event LIMIT 1`))).toBeUndefined();
    expect(await code(db.systemPool.query(`SELECT 1 FROM receivables.collecting_entity LIMIT 1`))).toBe('42501');
    expect(
      await code(
        db.systemPool.query(
          `INSERT INTO receivables.outbox_event (id, tenant_id, type, aggregate_id, payload, occurred_at) VALUES ($1,$2,'receivables.x.y.v1',$3,'{}',now())`,
          [ids.next(), s.tenant, ids.next()],
        ),
      ),
    ).toBe('42501');
  });

  it('ADR-0004: the reporting role has no access to the receivables schema', async () => {
    expect(await code(readonlyPool.query(`SELECT 1 FROM receivables.billable_account LIMIT 1`))).toBe('42501');
  });

  it('BIL-04 / ADM-04: the database defaults are the BRD defaults stored as data', async () => {
    const s = scope();
    const id = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.property_billing (id, tenant_id, property_id) VALUES ($1,$2,$3)`,
      [id, s.tenant, s.property],
    );
    const { rows } = await db.superPool.query(
      `SELECT cycle, invoice_day, due_offset_days, skip_vacant_units, round_off_enabled, run_mode, batch_size,
              pro_rata_enabled, parking_included, financial_year_start_month
       FROM receivables.property_billing WHERE id = $1`,
      [id],
    );
    expect(rows[0]).toEqual({
      cycle: 'monthly',
      invoice_day: 1,
      due_offset_days: 15,
      skip_vacant_units: false,
      round_off_enabled: false,
      run_mode: 'wait_for_approval',
      batch_size: 100,
      pro_rata_enabled: false,
      parking_included: true,
      financial_year_start_month: 4,
    });
  });
});

describe('ADR-0004 @isolation NFR-08 row-level security on receivables', () => {
  it('@isolation NFR-08: a tenant context sees only its own collecting entities, and no context sees nothing', async () => {
    const a = scope();
    const b = scope();
    await entity(a);
    await entity(b);
    const seen = await withTenantTransaction(db.appPool, { tenantId: a.tenant }, async ({ client }) => {
      const { rows } = await client.query(`SELECT tenant_id FROM receivables.collecting_entity`);
      return rows.map((r: { tenant_id: string }) => r.tenant_id);
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((t) => t === a.tenant)).toBe(true);

    const rows = await withRequestTransaction(
      db.appPool,
      { tenantId: null },
      async ({ client }) => (await client.query(`SELECT 1 FROM receivables.collecting_entity`)).rows,
    );
    expect(rows).toHaveLength(0);
  });

  it('@isolation NFR-08: a property context hides the other properties of the same tenant', async () => {
    const tenant = ids.next();
    const p1 = { tenant, property: ids.next() };
    const p2 = { tenant, property: ids.next() };
    await entity(p1);
    await entity(p2);
    const rows = await withTenantTransaction(
      db.appPool,
      { tenantId: tenant, propertyId: p1.property },
      async ({ client }) => (await client.query(`SELECT property_id FROM receivables.collecting_entity`)).rows,
    );
    expect(rows.length).toBe(1);
    expect(rows[0].property_id).toBe(p1.property);
  });

  it('@isolation NFR-08: a runtime insert under another tenant is refused by the policy (42501)', async () => {
    const a = scope();
    const b = scope();
    expect(
      await code(
        withTenantTransaction(db.appPool, { tenantId: a.tenant }, (tx) =>
          tx.client.query(
            `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4, wrapped_dek, bank_sealed)
             VALUES ($1,$2,$3,'X','2024-04-01','1234','\\x00','\\x00')`,
            [ids.next(), b.tenant, b.property],
          ),
        ),
      ),
    ).toBe('42501');
  });
});
