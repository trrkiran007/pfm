import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/**
 * I5 slice 2 migrations 0050 and 0051 (PAY-04, PAY-06, BR-PAY-06, BR-PAY-07, BR-PAY-08, RCT-02, BR-MNY-01, BR-MNY-03, BR-MNY-05,
 * OQ-07, OQ-114, ADR-0004, ADR-0008, ADR-0011, ADR-0015): payment, payment_allocation, payment_approval and receipt carry the
 * common columns, are RLS-forced, are never deleted, and freeze their substance by trigger for every role; the payment and
 * receipt machines are enforced by the database as well; number_series takes the `receipt` kind and the ledger the payment
 * entry types. Probed as the owner (superuser) and as ps_app inside its RLS context. Synthetic ids and bytes only.
 */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const TABLES = ['payment', 'payment_allocation', 'payment_approval', 'receipt'] as const;
const COMMON = [
  'id',
  'tenant_id',
  'property_id',
  'created_at',
  'updated_at',
  'created_by',
  'updated_by',
  'deleted_at',
  'version',
];
const q = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await db.superPool.query(text, params)).rows as T[];
const codeOf = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

interface Seed {
  readonly tenant: string;
  readonly property: string;
  readonly entity: string;
  readonly account: string;
  readonly series: string;
  readonly invoice: string;
}

/** A property with an entity, an account, an invoice series and one posted invoice of 1,000.00 (written as the owner). */
async function seed(): Promise<Seed> {
  const s = {
    tenant: ids.next(),
    property: ids.next(),
    entity: ids.next(),
    account: ids.next(),
    series: ids.next(),
    invoice: ids.next(),
  };
  await q(
    `INSERT INTO receivables.collecting_entity (id, tenant_id, property_id, legal_name, effective_from, account_last4,
       wrapped_dek, bank_sealed) VALUES ($1,$2,$3,'Synthetic Entity','2024-04-01','4321','\\x00','\\x00')`,
    [s.entity, s.tenant, s.property],
  );
  await q(`INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`, [
    s.account,
    s.tenant,
    s.property,
    ids.next(),
  ]);
  await q(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix,
       next_number, first_used_at) VALUES ($1,$2,$3,$4,'invoice',2026,'INV',2, now())`,
    [s.series, s.tenant, s.property, s.entity],
  );
  await q(
    `INSERT INTO receivables.invoice (id, tenant_id, property_id, account_id, number_series_id, sequence_no, number,
       financial_year, collecting_entity_id, entity_legal_name, source, status, issue_date, due_date, subtotal_minor,
       tax_minor, total_minor)
     VALUES ($1,$2,$3,$4,$5,1,'INV/2627/000001',2026,$6,'Synthetic Entity','ad_hoc','posted','2026-11-23','2026-12-08',
       100000, 0, 100000)`,
    [s.invoice, s.tenant, s.property, s.account, s.series, s.entity],
  );
  return s;
}

async function payment(s: Seed, over: Record<string, unknown> = {}): Promise<string> {
  const id = ids.next();
  const v = {
    state: 'success',
    amount_minor: 50_000,
    mode: 'cash',
    posted_at: new Date(),
    ...over,
  } as Record<string, unknown>;
  await q(
    `INSERT INTO receivables.payment (id, tenant_id, property_id, account_id, collecting_entity_id, channel, mode, state,
       amount_minor, payment_date, recorded_by, cash_limit_minor, backdate_limit_days, posted_at)
     VALUES ($1,$2,$3,$4,$5,'offline',$6,$7,$8,'2026-11-23',$9,2000000,30,$10)`,
    [id, s.tenant, s.property, s.account, s.entity, v.mode, v.state, v.amount_minor, ids.next(), v.posted_at],
  );
  return id;
}

async function receiptSeries(s: Seed): Promise<string> {
  const id = ids.next();
  await q(
    `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix)
     VALUES ($1,$2,$3,$4,'receipt',2026,'RCT')`,
    [id, s.tenant, s.property, s.entity],
  );
  return id;
}

async function receipt(s: Seed, paymentId: string, series: string, seq: number, over: Record<string, unknown> = {}) {
  const id = ids.next();
  const v = { state: 'issued', hmac: Buffer.from(ids.next().replace(/-/g, ''), 'hex'), ...over };
  await q(
    `INSERT INTO receivables.receipt (id, tenant_id, property_id, payment_id, account_id, collecting_entity_id,
       number_series_id, sequence_no, number, financial_year, state, amount_minor, issue_date, issued_at, token_hmac,
       verification_hmac_key_version, verification_sealed, verification_seal_key_version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,2026,$10,50000,'2026-11-23',now(),$11,1,decode(repeat('ab', 40), 'hex'),1)`,
    [
      id,
      s.tenant,
      s.property,
      paymentId,
      s.account,
      s.entity,
      series,
      seq,
      `RCT/2627/${String(seq).padStart(6, '0')}`,
      v.state,
      v.hmac,
    ],
  );
  return id;
}

const asApp = (s: Seed, text: string, params: unknown[] = [], ctx?: { tenantId: string; propertyId: string | null }) =>
  withTenantTransaction(db.appPool, ctx ?? { tenantId: s.tenant, propertyId: s.property }, ({ client }) =>
    client.query(text, params),
  );

describe('ADR-0004 / CLAUDE.md section 6 the payment and receipt tables', () => {
  it.each(TABLES)('BRD section 8: %s has every common column and the property id', async (table) => {
    const cols = (
      await q<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'receivables' AND table_name = $1`,
        [table],
      )
    ).map((r) => r.column_name);
    expect(cols).toEqual(expect.arrayContaining(COMMON));
  });

  it.each(TABLES)(
    'ADR-0004: %s has row-level security enabled and forced, with the tenant and property policies',
    async (table) => {
      const [rls] = await q<{ on: boolean; forced: boolean }>(
        `SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE oid = ('receivables.' || $1)::regclass`,
        [table],
      );
      expect(rls).toEqual({ on: true, forced: true });
      const policies = (
        await q<{ policyname: string }>(
          `SELECT policyname FROM pg_policies WHERE schemaname = 'receivables' AND tablename = $1`,
          [table],
        )
      ).map((r) => r.policyname);
      expect(policies.sort()).toEqual(['property_scope', 'tenant_isolation']);
    },
  );

  it.each(TABLES)(
    'BR-MNY-03 / BR-ACC-04: %s is never deleted by ps_app, and ps_system and ps_readonly hold nothing',
    async (table) => {
      const [r] = await q<{ app_delete: boolean; sys: boolean; ro: boolean }>(
        `SELECT has_table_privilege('ps_app', 'receivables.' || $1, 'DELETE') AS app_delete,
              has_table_privilege('ps_system', 'receivables.' || $1, 'SELECT,INSERT,UPDATE,DELETE') AS sys,
              has_table_privilege('ps_readonly', 'receivables.' || $1, 'SELECT') AS ro`,
        [table],
      );
      expect(r).toEqual({ app_delete: false, sys: false, ro: false });
    },
  );

  it.each(TABLES)('BR-ACC-04 / BR-MNY-03: %s refuses a soft delete as well', async (table) => {
    const defs = (
      await q<{ def: string }>(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE contype = 'c' AND conrelid = ('receivables.' || $1)::regclass`,
        [table],
      )
    ).map((r) => r.def);
    expect(defs).toContain('CHECK ((deleted_at IS NULL))');
  });

  it.each(['0050_receivables_payments.sql', '0051_receivables_receipts.sql'])(
    'ADR-0004: %s revokes ALL from ps_readonly and ps_system on each table it creates, by name',
    (file) => {
      const sql = readFileSync(join(resolve(__dirname, '../../../../infra/db/migrations'), file), 'utf8').replace(
        /--[^\n]*/g,
        '',
      );
      const created = [...sql.matchAll(/CREATE TABLE (receivables\.\w+)/g)].map((m) => m[1]);
      expect(created.length).toBeGreaterThan(0);
      for (const role of ['ps_readonly', 'ps_system']) {
        const revoked = [
          ...sql.matchAll(new RegExp(`REVOKE ALL ON ((?:receivables\\.\\w+[,\\s]+)+)FROM ${role}`, 'g')),
        ].flatMap((m) => m[1]!.split(/[,\s]+/).filter(Boolean));
        expect(revoked.sort(), role).toEqual(created.sort());
      }
    },
  );
});

describe('BR-MNY-03 / ADR-0011 payment rows', () => {
  it('BR-MNY-01: an amount of zero or less, an unknown mode or an unknown state is refused (23514)', async () => {
    const s = await seed();
    expect(await codeOf(payment(s, { amount_minor: 0 }))).toBe('23514');
    expect(await codeOf(payment(s, { mode: 'barter' }))).toBe('23514');
    expect(await codeOf(payment(s, { state: 'lost' }))).toBe('23514');
  });

  it('BR-MNY-03: the substance of a payment never changes, for the owner either (23514)', async () => {
    const s = await seed();
    const id = await payment(s);
    for (const set of [
      'amount_minor = 1',
      `mode = 'upi'`,
      `payment_date = '2026-11-01'`,
      `reference = 'X'`,
      `account_id = gen_random_uuid()`,
      'recorded_by = gen_random_uuid()',
      'cash_limit_minor = 1',
      `manual_allocation = '[]'::jsonb`,
    ])
      expect(await codeOf(q(`UPDATE receivables.payment SET ${set} WHERE id = $1`, [id])), set).toBe('23514');
  });

  it('ADR-0011: pending_confirmation may become success or rejected; success never goes back; rejected is terminal', async () => {
    const s = await seed();
    const pending = await payment(s, { state: 'pending_confirmation', posted_at: null });
    await q(
      `UPDATE receivables.payment SET state = 'success', posted_at = now(), version = version + 1 WHERE id = $1`,
      [pending],
    );
    expect(
      await codeOf(q(`UPDATE receivables.payment SET state = 'pending_confirmation' WHERE id = $1`, [pending])),
    ).toBe('23514');
    const other = await payment(s, { state: 'pending_confirmation', posted_at: null });
    await q(`UPDATE receivables.payment SET state = 'rejected' WHERE id = $1`, [other]);
    expect(await codeOf(q(`UPDATE receivables.payment SET state = 'success' WHERE id = $1`, [other]))).toBe('23514');
  });

  it('ADR-0011: a posted payment keeps its posting instant; a pending one has none', async () => {
    const s = await seed();
    expect(await codeOf(payment(s, { state: 'success', posted_at: null }))).toBe('23514');
    expect(await codeOf(payment(s, { state: 'pending_confirmation', posted_at: new Date() }))).toBe('23514');
    const id = await payment(s);
    expect(
      await codeOf(q(`UPDATE receivables.payment SET posted_at = now() + interval '1 day' WHERE id = $1`, [id])),
    ).toBe('23514');
  });

  it('BR-MNY-03: no role deletes or truncates a payment', async () => {
    const s = await seed();
    const id = await payment(s);
    expect(await codeOf(q(`DELETE FROM receivables.payment WHERE id = $1`, [id]))).toBe('42501');
    expect(await codeOf(asApp(s, `DELETE FROM receivables.payment WHERE id = $1`, [id]))).toBe('42501');
    expect(await codeOf(q(`TRUNCATE receivables.payment CASCADE`))).toBe('42501');
  });

  it('NFR-08: another tenant or another property reads no payment of this one (RLS)', async () => {
    const s = await seed();
    const id = await payment(s);
    expect((await asApp(s, `SELECT id FROM receivables.payment WHERE id = $1`, [id])).rowCount).toBe(1);
    expect(
      (
        await asApp(s, `SELECT id FROM receivables.payment WHERE id = $1`, [id], {
          tenantId: ids.next(),
          propertyId: null,
        })
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await asApp(s, `SELECT id FROM receivables.payment WHERE id = $1`, [id], {
          tenantId: s.tenant,
          propertyId: ids.next(),
        })
      ).rowCount,
    ).toBe(0);
  });
});

describe('OQ-114 / BR-MNY-03 payment allocations', () => {
  const alloc = (s: Seed, paymentId: string, amount: number, invoice = s.invoice, account = s.account) =>
    q(
      `INSERT INTO receivables.payment_allocation (id, tenant_id, property_id, account_id, payment_id, invoice_id, amount_minor,
         line_breakdown) VALUES ($1,$2,$3,$4,$5,$6,$7,'[]'::jsonb)`,
      [ids.next(), s.tenant, s.property, account, paymentId, invoice, amount],
    );

  it('OQ-114: an allocation is a positive amount on an invoice of the payment account; it is append-only for every role', async () => {
    const s = await seed();
    const p = await payment(s);
    await alloc(s, p, 50_000);
    expect(await codeOf(alloc(s, p, 0))).toBe('23514');
    // Another account of the property: the composite key refuses an invoice of a different account (23503).
    const other = ids.next();
    await q(`INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id) VALUES ($1,$2,$3,$4)`, [
      other,
      s.tenant,
      s.property,
      ids.next(),
    ]);
    expect(await codeOf(alloc(s, await payment(s), 1, s.invoice, other))).toBe('23503');
    expect(
      await codeOf(q(`UPDATE receivables.payment_allocation SET amount_minor = 1 WHERE payment_id = $1`, [p])),
    ).toBe('42501');
    expect(await codeOf(q(`DELETE FROM receivables.payment_allocation WHERE payment_id = $1`, [p]))).toBe('42501');
    expect(
      await codeOf(asApp(s, `UPDATE receivables.payment_allocation SET provisional = true WHERE payment_id = $1`, [p])),
    ).toBe('42501');
  });

  it('OQ-05: the provisional flag defaults to false', async () => {
    const s = await seed();
    const p = await payment(s);
    await alloc(s, p, 10_000);
    const [row] = await q<{ provisional: boolean }>(
      `SELECT provisional FROM receivables.payment_allocation WHERE payment_id = $1`,
      [p],
    );
    expect(row?.provisional).toBe(false);
  });
});

describe('OQ-07 payment approvals', () => {
  const approval = (s: Seed, paymentId: string, kind: string) =>
    q(
      `INSERT INTO receivables.payment_approval (id, tenant_id, property_id, payment_id, kind) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [ids.next(), s.tenant, s.property, paymentId, kind],
    );

  it('OQ-07: one approval per kind and payment; an unknown kind is refused', async () => {
    const s = await seed();
    const p = await payment(s, { state: 'pending_confirmation', posted_at: null });
    await approval(s, p, 'cash_limit');
    await approval(s, p, 'backdate');
    expect(await codeOf(approval(s, p, 'cash_limit'))).toBe('23505');
    expect(await codeOf(approval(s, p, 'favour'))).toBe('23514');
  });

  it('OQ-07: a decision names its decider and instant, a rejection its reason; a decided approval is fixed', async () => {
    const s = await seed();
    const p = await payment(s, { state: 'pending_confirmation', posted_at: null });
    const [a] = await approval(s, p, 'cash_limit');
    const id = (a as { id: string }).id;
    expect(await codeOf(q(`UPDATE receivables.payment_approval SET decision = 'approved' WHERE id = $1`, [id]))).toBe(
      '23514',
    );
    expect(
      await codeOf(
        q(
          `UPDATE receivables.payment_approval SET decision = 'rejected', decided_by = gen_random_uuid(), decided_at = now() WHERE id = $1`,
          [id],
        ),
      ),
    ).toBe('23514');
    await q(
      `UPDATE receivables.payment_approval SET decision = 'approved', decided_by = gen_random_uuid(), decided_at = now() WHERE id = $1`,
      [id],
    );
    expect(
      await codeOf(
        q(`UPDATE receivables.payment_approval SET decision = 'rejected', reason = 'x' WHERE id = $1`, [id]),
      ),
    ).toBe('23514');
    expect(await codeOf(q(`DELETE FROM receivables.payment_approval WHERE id = $1`, [id]))).toBe('42501');
  });
});

describe('BR-PAY-08 / RCT-02 / ADR-0008 receipts', () => {
  it('BR-PAY-08: exactly one receipt per payment (23505)', async () => {
    const s = await seed();
    const p = await payment(s);
    const series = await receiptSeries(s);
    await receipt(s, p, series, 1);
    expect(await codeOf(receipt(s, p, series, 2))).toBe('23505');
  });

  it('BR-MNY-05: a receipt sequence is used once per series; the number has the PREFIX/YYYY/NNNNNN form', async () => {
    const s = await seed();
    const series = await receiptSeries(s);
    await receipt(s, await payment(s), series, 1);
    expect(await codeOf(receipt(s, await payment(s), series, 1))).toBe('23505');
    const bad = ids.next();
    expect(
      await codeOf(
        q(
          `INSERT INTO receivables.receipt (id, tenant_id, property_id, payment_id, account_id, collecting_entity_id,
             number_series_id, sequence_no, number, financial_year, state, amount_minor, issue_date, issued_at, token_hmac)
           VALUES ($1,$2,$3,$4,$5,$6,$7,9,'RCT-9',2026,'issued',50000,'2026-11-23',now(),'\\x0102')`,
          [bad, s.tenant, s.property, await payment(s), s.account, s.entity, series],
        ),
      ),
    ).toBe('23514');
  });

  it('ADR-0008: the verification HMAC is required and unique; no column holds a raw token', async () => {
    const s = await seed();
    const series = await receiptSeries(s);
    const hmac = Buffer.alloc(32, 7);
    await receipt(s, await payment(s), series, 1, { hmac });
    expect(await codeOf(receipt(s, await payment(s), series, 2, { hmac }))).toBe('23505');
    expect(await codeOf(receipt(s, await payment(s), series, 3, { hmac: null }))).toBe('23502');
    const cols = (
      await q<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'receivables' AND table_name = 'receipt'`,
      )
    ).map((r) => r.column_name);
    expect(cols.filter((c) => /token/.test(c))).toEqual(['token_hmac']);
  });

  it('BR-MNY-03: a receipt substance is fixed; issued may only become cancelled; cancelled is terminal; never deleted', async () => {
    const s = await seed();
    const series = await receiptSeries(s);
    const id = await receipt(s, await payment(s), series, 1);
    for (const set of [
      'amount_minor = 1',
      `number = 'RCT/2627/000009'`,
      'sequence_no = 9',
      `issue_date = '2026-11-01'`,
    ])
      expect(await codeOf(q(`UPDATE receivables.receipt SET ${set} WHERE id = $1`, [id])), set).toBe('23514');
    expect(await codeOf(q(`UPDATE receivables.receipt SET state = 'provisional' WHERE id = $1`, [id]))).toBe('23514');
    await q(`UPDATE receivables.receipt SET state = 'cancelled', cancelled_at = now() WHERE id = $1`, [id]);
    expect(
      await codeOf(q(`UPDATE receivables.receipt SET state = 'issued', cancelled_at = NULL WHERE id = $1`, [id])),
    ).toBe('23514');
    expect(await codeOf(q(`DELETE FROM receivables.receipt WHERE id = $1`, [id]))).toBe('42501');
    expect(await codeOf(asApp(s, `DELETE FROM receivables.receipt WHERE id = $1`, [id]))).toBe('42501');
  });
});

describe('RCT-02 / ADR-0015 the series and ledger take the payment kinds', () => {
  it('RCT-02: number_series takes the receipt kind and still refuses any other', async () => {
    const s = await seed();
    await receiptSeries(s);
    expect(
      await codeOf(
        q(
          `INSERT INTO receivables.number_series (id, tenant_id, property_id, collecting_entity_id, series, financial_year, prefix)
           VALUES ($1,$2,$3,$4,'voucher',2026,'VCH')`,
          [ids.next(), s.tenant, s.property, s.entity],
        ),
      ),
    ).toBe('23514');
  });

  it('ADR-0015: the ledger takes payment_received, payment_reversed, cheque_bounced and allocation_cleared, and no other new type', async () => {
    const s = await seed();
    let seq = 0;
    const entry = (type: string) =>
      q(
        `INSERT INTO receivables.ledger_entry (id, tenant_id, property_id, account_id, seq, business_date, entry_type,
           balance_delta, advance_delta, balance_after, advance_after, ref_type, ref_id)
         VALUES ($1,$2,$3,$4,$5,'2026-11-23',$6,0,1,0,$5,'payment',$7)`,
        [ids.next(), s.tenant, s.property, s.account, ++seq, type, ids.next()],
      );
    for (const t of ['payment_received', 'payment_reversed', 'cheque_bounced', 'allocation_cleared']) await entry(t);
    expect(await codeOf(entry('payment_lost'))).toBe('23514');
  });
});
