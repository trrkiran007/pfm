import { recomputeLedger, type LedgerDelta } from '@propsquare/domain-receivables';
import {
  cancelInvoice,
  postInvoices,
  type PostingContext,
  type ReceivablesUnitOfWork,
} from '@propsquare/application-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SubjectBillToSeal } from '../src/invoice-repositories';
import { PgReceivablesUnitOfWork } from '../src/unit-of-work';
import { AUDIT_KEY, makeWorld, value, type TestWorld } from './support/world';
import { startDb, type TestDb } from './support/db';

/**
 * I4 slice 2 posting, cancellation and the lock order, proved by reading PostgreSQL back (BIL-08, BIL-10, BR-MNY-02,
 * BR-MNY-03, BR-MNY-04, BR-MNY-05, BR-MNY-06, BR-RWA-01, BR-ACC-01, BR-BIL-08, OQ-64, OQ-67, OQ-68, OQ-78, OQ-84;
 * ADR-0007, ADR-0015). Each test seeds its own tenant and properties. Concurrency tests are named @concurrency.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-23T10:00:00';

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const RESIDENT = 'Synthetic Resident One';
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };

/** A property with its first collecting entity in force from today (IST). */
async function readyProperty(w: TestWorld): Promise<string> {
  const property = w.property();
  const created = await w.create(property);
  value(created);
  return property;
}

function addUnit(
  w: TestWorld,
  property: string,
  status: 'occupied' | 'vacant' | 'blocked' = 'vacant',
  code?: string,
): string {
  const id = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id, status, code });
  return id;
}

function addMember(w: TestWorld, property: string, name: string, status: 'active' | 'archived' = 'active'): string {
  const id = ids.next();
  w.parties.memberRows.push({ tenantId: w.tenant, propertyId: property, id, name, status });
  return id;
}

function occupy(w: TestWorld, property: string, unitId: string, memberId: string): void {
  w.parties.occupants.push({ tenantId: w.tenant, propertyId: property, unitId, memberId });
}

let keySeq = 0;
const key = () => `inv-${ids.next()}-${++keySeq}`;

/** An ad-hoc invoice request for one unit, one line of 1,000.00 at 18%. */
function post(w: TestWorld, property: string, unitId: string, over: Record<string, unknown> = {}, k = key()) {
  return w.svc.invoices.create(
    w.admin,
    property,
    { target: { unitId }, lines: [{ ...LINE }], ...over },
    { key: k, requestHash: `h-${k}` },
    w.meta,
  );
}

async function accountOf(property: string, unitId: string) {
  const { rows } = await db.superPool.query<{
    id: string;
    balance_minor: bigint;
    advance_balance_minor: bigint;
    ledger_seq: bigint;
    version: number;
  }>(
    `SELECT id, balance_minor, advance_balance_minor, ledger_seq, version FROM receivables.billable_account
      WHERE property_id = $1 AND unit_id = $2`,
    [property, unitId],
  );
  return rows[0];
}

async function ledgerOf(accountId: string) {
  const { rows } = await db.superPool.query<{
    seq: bigint;
    business_date: string;
    entry_type: string;
    balance_delta: bigint;
    advance_delta: bigint;
    balance_after: bigint;
    advance_after: bigint;
    ref_id: string;
  }>(
    `SELECT seq, business_date::text, entry_type, balance_delta, advance_delta, balance_after, advance_after, ref_id
       FROM receivables.ledger_entry WHERE account_id = $1 ORDER BY seq`,
    [accountId],
  );
  return rows;
}

async function invoicesOf(property: string) {
  const { rows } = await db.superPool.query<{
    id: string;
    number: string | null;
    sequence_no: number | null;
    status: string;
    issue_date: string | null;
    due_date: string | null;
    total_minor: bigint;
    subtotal_minor: bigint;
    tax_minor: bigint;
    round_off_minor: bigint;
    bill_to_member_id: string | null;
    bill_to_sealed: Buffer | null;
    collecting_entity_id: string;
    account_id: string;
    cancel_reason: string | null;
    version: number;
  }>(
    `SELECT id, number, sequence_no, status, issue_date::text, due_date::text, total_minor, subtotal_minor, tax_minor,
            round_off_minor, bill_to_member_id, bill_to_sealed, collecting_entity_id, account_id, cancel_reason, version
       FROM receivables.invoice WHERE property_id = $1 ORDER BY number NULLS LAST, id`,
    [property],
  );
  return rows;
}

async function seriesOf(property: string, year: number) {
  const { rows } = await db.superPool.query<{
    id: string;
    prefix: string;
    next_number: number;
    collecting_entity_id: string;
  }>(
    `SELECT id, prefix, next_number, collecting_entity_id FROM receivables.number_series
      WHERE property_id = $1 AND series = 'invoice' AND financial_year = $2 AND retired_at IS NULL`,
    [property, year],
  );
  return rows;
}

describe('BIL-08 an ad-hoc invoice is posted in one transaction with its ledger row and cached balance', () => {
  it('BIL-08 / BR-MNY-05: a unit invoice gets a number, totals, due date, a ledger row and the cached balance', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const r = value(await post(w, property, unit));
    expect(r.status).toBe(201);
    expect(r.body.number).toBe('INV/2627/000001');
    expect(r.body.totalMinor).toBe(118_000);
    expect(r.body.status).toBe('posted');

    const [row] = await invoicesOf(property);
    expect(row).toMatchObject({
      number: 'INV/2627/000001',
      sequence_no: 1,
      status: 'posted',
      issue_date: '2026-11-23',
      due_date: '2026-12-08',
      subtotal_minor: 100_000n,
      tax_minor: 18_000n,
      round_off_minor: 0n,
      total_minor: 118_000n,
    });
    const account = await accountOf(property, unit);
    expect(account?.balance_minor).toBe(118_000n);
    const ledger = await ledgerOf(account!.id);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      seq: 1n,
      business_date: '2026-11-23',
      entry_type: 'invoice_posted',
      balance_delta: 118_000n,
      balance_after: 118_000n,
      ref_id: row!.id,
    });
  });

  it('BR-MNY-05: consecutive invoices take consecutive numbers, 000001 then 000002', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    value(await post(w, property, unit));
    const second = value(await post(w, property, unit));
    expect(second.body.number).toBe('INV/2627/000002');
    const series = await seriesOf(property, 2026);
    expect(series[0]?.next_number).toBe(3);
  });

  it('BR-MNY-04: the cached balance equals the recomputation from the ledger after several postings', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    for (let i = 0; i < 3; i++) value(await post(w, property, unit));
    const account = await accountOf(property, unit);
    const ledger = await ledgerOf(account!.id);
    const deltas: LedgerDelta[] = ledger.map((e) => ({ balanceDelta: e.balance_delta, advanceDelta: e.advance_delta }));
    const recomputed = value(recomputeLedger(deltas));
    expect(recomputed.balance).toBe(account!.balance_minor);
    expect(recomputed.advance).toBe(account!.advance_balance_minor);
    expect(account!.balance_minor).toBe(354_000n);
  });

  it('BR-MNY-06: the issue date and the ledger business date are the property-local day, not the UTC day', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    w.setTime('2026-11-23T00:30:00');
    value(await post(w, property, unit));
    const [row] = await invoicesOf(property);
    expect(row?.issue_date).toBe('2026-11-23');
    const account = await accountOf(property, unit);
    expect((await ledgerOf(account!.id))[0]?.business_date).toBe('2026-11-23');
  });

  it('BR-MNY-02: with round-off on, a 1,000.50 invoice carries a separate untaxed +0.50 line and a whole-rupee total', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    value(await w.svc.settings.update(w.admin, property, { roundOffEnabled: true }, 1, w.meta));
    const unit = addUnit(w, property);
    const r = value(
      await post(w, property, unit, { lines: [{ description: 'Levy', taxRateBp: 0, amountMinor: 100_050 }] }),
    );
    expect(r.body.roundOffMinor).toBe(50);
    expect(r.body.totalMinor).toBe(100_100);
    const { rows } = await db.superPool.query<{ kind: string; amount_minor: bigint; tax_minor: bigint }>(
      `SELECT kind, amount_minor, tax_minor FROM receivables.invoice_line WHERE invoice_id = $1 ORDER BY position`,
      [r.body.id],
    );
    expect(rows).toEqual([
      { kind: 'charge', amount_minor: 100_050n, tax_minor: 0n },
      { kind: 'round_off', amount_minor: 50n, tax_minor: 0n },
    ]);
  });

  it('BR-MNY-02: each line is taxed half-up and the tax is the sum of the rounded lines', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const r = value(
      await post(w, property, unit, {
        lines: [
          { description: 'A', taxRateBp: 1800, amountMinor: 3 },
          { description: 'B', taxRateBp: 1800, amountMinor: 3 },
        ],
      }),
    );
    expect(r.body.taxMinor).toBe(2);
    expect(r.body.totalMinor).toBe(8);
  });

  it('OQ-64: a vacant unit is billed to its account with no bill-to person', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'vacant');
    const r = value(await post(w, property, unit));
    expect(r.body.billTo).toBeNull();
    const [row] = await invoicesOf(property);
    expect(row?.bill_to_member_id).toBeNull();
    expect(row?.bill_to_sealed).toBeNull();
  });

  it('OQ-78: the bill-to name of an occupied unit is sealed, opened on read, and never in clear anywhere it is stored', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'occupied');
    const member = addMember(w, property, RESIDENT);
    occupy(w, property, unit, member);
    const r = value(await post(w, property, unit));
    expect(r.body.billTo).toEqual({ memberId: member, name: RESIDENT });

    const [row] = await invoicesOf(property);
    expect(row?.bill_to_member_id).toBe(member);
    expect(row?.bill_to_sealed).not.toBeNull();
    expect(row!.bill_to_sealed!.indexOf(Buffer.from(RESIDENT))).toBe(-1);

    const stored = await db.superPool.query<{ response: unknown }>(
      `SELECT response FROM receivables.idempotency_key WHERE tenant_id = $1`,
      [w.tenant],
    );
    const outbox = await db.superPool.query(`SELECT payload FROM receivables.outbox_event WHERE tenant_id = $1`, [
      w.tenant,
    ]);
    const audit = await db.superPool.query(
      `SELECT before::text, after::text FROM audit.audit_log WHERE tenant_id = $1`,
      [w.tenant],
    );
    for (const text of [JSON.stringify(stored.rows), JSON.stringify(outbox.rows), JSON.stringify(audit.rows)])
      expect(text.includes(RESIDENT)).toBe(false);

    const read = value(await w.svc.invoices.get(w.admin, property, r.body.id, false, w.meta));
    expect(read.billTo?.name).toBe(RESIDENT);
  });

  it('OQ-64: a member account is billed to the member; an archived member is 404', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const member = addMember(w, property, 'Synthetic Member Two');
    const ok = value(
      await w.svc.invoices.create(
        w.admin,
        property,
        { target: { memberId: member }, lines: [{ ...LINE }] },
        { key: key(), requestHash: 'm' },
        w.meta,
      ),
    );
    expect(ok.body.billTo?.name).toBe('Synthetic Member Two');
    const gone = addMember(w, property, 'Synthetic Member Three', 'archived');
    const refused = await w.svc.invoices.create(
      w.admin,
      property,
      { target: { memberId: gone }, lines: [{ ...LINE }] },
      { key: key(), requestHash: 'g' },
      w.meta,
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('NOT_FOUND');
  });

  it('BR-ACC-01: a unit of another property is an audited 404 that writes no invoice', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const other = await readyProperty(w);
    const foreign = addUnit(w, other);
    const refused = await post(w, property, foreign);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('NOT_FOUND');
    expect(await invoicesOf(property)).toEqual([]);
    const denials = await db.superPool.query(`SELECT count(*)::int AS n FROM audit.audit_log WHERE entity_id = $1`, [
      foreign,
    ]);
    expect(denials.rows[0]?.n).toBeGreaterThanOrEqual(1);
  });

  it('BIL-08: a zero-total invoice is refused before any write (OQ-72) and takes no number', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const refused = await post(w, property, unit, {
      lines: [{ description: 'Nothing', taxRateBp: 0, amountMinor: 0 }],
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('VALIDATION_FAILED');
    expect(await invoicesOf(property)).toEqual([]);
    expect((await seriesOf(property, 2026))[0]?.next_number).toBe(1);
  });
});

describe('OQ-67 / BR-RWA-01 the entity on the issue date; ENTITY_CHANGE_PENDING; no entity', () => {
  it('BR-RWA-01: an invoice keeps the entity in force on its issue date after a later change', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const first = value(await post(w, property, unit));
    const entityA = (await invoicesOf(property))[0]!.collecting_entity_id;
    value(
      await w.svc.invoices.cancel(
        w.admin,
        property,
        first.body.id,
        { reason: 'Raised in error', version: 1 },
        { key: key(), requestHash: 'c' },
        w.meta,
      ),
    );
    const [list] = await db.superPool
      .query<{ id: string; version: number }>(
        `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1 AND cancelled_at IS NULL AND deleted_at IS NULL ORDER BY effective_from`,
        [property],
      )
      .then((r) => [r.rows[0]]);
    expect(list).toBeDefined();
    value(
      await w.create(property, {
        replacesEntityId: list!.id,
        replacesVersion: list!.version,
        legalName: 'Synthetic Successor Trust',
      }),
    );
    w.setTime('2026-11-24T10:00:00');
    const later = value(await post(w, property, unit));
    expect(later.body.collectingEntity.legalName).toBe('Synthetic Successor Trust');
    const rows = await invoicesOf(property);
    expect(rows.find((x) => x.id === first.body.id)?.collecting_entity_id).toBe(entityA);
  });

  it('OQ-67: while a change is scheduled for tomorrow, posting today is refused with ENTITY_CHANGE_PENDING and takes no number', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const [entity] = await db.superPool
      .query<{ id: string; version: number }>(
        `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1`,
        [property],
      )
      .then((r) => [r.rows[0]]);
    value(
      await w.create(property, {
        replacesEntityId: entity!.id,
        replacesVersion: entity!.version,
        legalName: 'Synthetic Successor Trust',
      }),
    );
    const refused = await post(w, property, unit);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('ENTITY_CHANGE_PENDING');
    expect(await invoicesOf(property)).toEqual([]);
    expect((await seriesOf(property, 2026))[0]?.next_number).toBe(1);
  });

  it('ADR-0015: a property that never had a collecting entity refuses to post with NO_COLLECTING_ENTITY', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = w.property();
    const unit = addUnit(w, property);
    const refused = await post(w, property, unit);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('NO_COLLECTING_ENTITY');
    expect(await invoicesOf(property)).toEqual([]);
  });

  it('ORG-07: an archived property refuses postings with PROPERTY_ARCHIVED and still answers reads', async () => {
    const state = { archived: false };
    const w = makeWorld(db, IST_DAY, {
      properties: {
        find: async (t, p) => ({
          timezone: 'Asia/Kolkata',
          archived: state.archived && t !== '' && p !== '',
          name: 'Green Meadows',
        }),
      },
    });
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const first = value(await post(w, property, unit));
    state.archived = true;
    const refused = await post(w, property, unit);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('PROPERTY_ARCHIVED');
    const read = value(await w.svc.invoices.get(w.admin, property, first.body.id, false, w.meta));
    expect(read.id).toBe(first.body.id);
  });
});

describe('BIL-10 / BR-BIL-08 / BR-MNY-03 cancellation', () => {
  it('BIL-10: a posted unpaid invoice is cancelled with its reason; the number stays and the series does not move', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const r = value(await post(w, property, unit));
    const before = (await seriesOf(property, 2026))[0];
    const out = value(
      await w.svc.invoices.cancel(
        w.admin,
        property,
        r.body.id,
        { reason: 'Raised in error', version: 1 },
        { key: key(), requestHash: 'c' },
        w.meta,
      ),
    );
    expect(out.body.status).toBe('cancelled');
    expect(out.body.number).toBe('INV/2627/000001');
    const [row] = await invoicesOf(property);
    expect(row).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'Raised in error',
      version: 2,
      number: 'INV/2627/000001',
    });
    expect((await seriesOf(property, 2026))[0]).toEqual(before);
    const account = await accountOf(property, unit);
    expect(account?.balance_minor).toBe(0n);
    const ledger = await ledgerOf(account!.id);
    expect(ledger.map((e) => e.entry_type)).toEqual(['invoice_posted', 'invoice_cancelled']);
    expect(ledger[1]).toMatchObject({ balance_delta: -118_000n, balance_after: 0n, ref_id: r.body.id });
    const recomputed = value(
      recomputeLedger(ledger.map((e) => ({ balanceDelta: e.balance_delta, advanceDelta: e.advance_delta }))),
    );
    expect(recomputed.balance).toBe(account!.balance_minor);
    const events = await db.superPool.query(`SELECT type FROM receivables.outbox_event WHERE aggregate_id = $1`, [
      r.body.id,
    ]);
    expect(events.rows.map((e) => e.type).sort()).toEqual([
      'receivables.invoice.cancelled.v1',
      'receivables.invoice.posted.v1',
    ]);
  });

  it('BIL-10: a stale version is refused with VERSION_CONFLICT', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const r = value(await post(w, property, unit));
    const stale = await w.svc.invoices.cancel(
      w.admin,
      property,
      r.body.id,
      { reason: 'Old', version: 7 },
      { key: key(), requestHash: 's' },
      w.meta,
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('VERSION_CONFLICT');
  });

  it('BIL-09: a cancelled invoice cannot be cancelled again (INVALID_STATE)', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const r = value(await post(w, property, unit));
    value(
      await w.svc.invoices.cancel(
        w.admin,
        property,
        r.body.id,
        { reason: 'Once', version: 1 },
        { key: key(), requestHash: 'a' },
        w.meta,
      ),
    );
    const again = await w.svc.invoices.cancel(
      w.admin,
      property,
      r.body.id,
      { reason: 'Twice', version: 2 },
      { key: key(), requestHash: 'b' },
      w.meta,
    );
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe('INVALID_STATE');
  });

  it('BR-BIL-08: an invoice with an applied credit cannot be cancelled (INVOICE_HAS_ALLOCATIONS)', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const r = value(await post(w, property, unit));
    const account = await accountOf(property, unit);
    const lot = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,'2026-04-01',50000,'opening_advance','opening',$5)`,
      [lot, w.tenant, property, account!.id, ids.next()],
    );
    await db.superPool.query(
      `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, amount_minor)
       VALUES ($1,$2,$3,$4,$5,$6,40000)`,
      [ids.next(), w.tenant, property, account!.id, lot, r.body.id],
    );
    const refused = await w.svc.invoices.cancel(
      w.admin,
      property,
      r.body.id,
      { reason: 'Wrong', version: 1 },
      { key: key(), requestHash: 'x' },
      w.meta,
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('INVOICE_HAS_ALLOCATIONS');
  });

  it('OQ-62: once the application is reversed (a new row) the invoice can be cancelled', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const r = value(await post(w, property, unit));
    const account = await accountOf(property, unit);
    const lot = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.advance_credit (id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id)
       VALUES ($1,$2,$3,$4,'2026-04-01',50000,'opening_advance','opening',$5)`,
      [lot, w.tenant, property, account!.id, ids.next()],
    );
    const applied = ids.next();
    await db.superPool.query(
      `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, amount_minor)
       VALUES ($1,$2,$3,$4,$5,$6,40000)`,
      [applied, w.tenant, property, account!.id, lot, r.body.id],
    );
    await db.superPool.query(
      `INSERT INTO receivables.credit_application (id, tenant_id, property_id, account_id, lot_id, invoice_id, reverses_id, amount_minor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,-40000)`,
      [ids.next(), w.tenant, property, account!.id, lot, r.body.id, applied],
    );
    const out = await w.svc.invoices.cancel(
      w.admin,
      property,
      r.body.id,
      { reason: 'Corrected', version: 1 },
      { key: key(), requestHash: 'y' },
      w.meta,
    );
    expect(out.ok).toBe(true);
  });

  it('BR-BIL-08: an invoice with a recorded payment cannot be cancelled (INVOICE_HAS_ALLOCATIONS)', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const r = value(await post(w, property, unit));
    await db.superPool.query(`UPDATE receivables.invoice SET amount_paid_minor = 1000 WHERE id = $1`, [r.body.id]);
    const refused = await w.svc.invoices.cancel(
      w.admin,
      property,
      r.body.id,
      { reason: 'Paid', version: 1 },
      { key: key(), requestHash: 'p' },
      w.meta,
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('INVOICE_HAS_ALLOCATIONS');
  });

  it('BR-ACC-01: a front desk actor cannot cancel an invoice (403), and nothing changes', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const r = value(await post(w, property, unit));
    const desk = w.actor('FRONT_DESK', property);
    const refused = await w.svc.invoices.cancel(
      desk,
      property,
      r.body.id,
      { reason: 'No', version: 1 },
      { key: key(), requestHash: 'f' },
      w.meta,
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('FORBIDDEN');
    const [row] = await invoicesOf(property);
    expect(row?.status).toBe('posted');
  });
});

describe('ADR-0007 idempotency of the invoice writes', () => {
  it('ADR-0007: the same key and body replays the first invoice; no second invoice and no second number', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const k = key();
    const first = value(await post(w, property, unit, {}, k));
    const again = value(await post(w, property, unit, {}, k));
    expect(again.replayed).toBe(true);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.number).toBe('INV/2627/000001');
    expect(await invoicesOf(property)).toHaveLength(1);
    expect((await seriesOf(property, 2026))[0]?.next_number).toBe(2);
  });

  it('ADR-0007: the same key with another body is IDEMPOTENCY_KEY_REUSED', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const k = key();
    value(await post(w, property, unit, {}, k));
    const other = await w.svc.invoices.create(
      w.admin,
      property,
      { target: { unitId: unit }, lines: [{ ...LINE, amountMinor: 200_000 }] },
      { key: k, requestHash: 'different-body' },
      w.meta,
    );
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('OQ-85 / OQ-78: a replay returns the bill-to name from the sealed form; the stored response is never in clear', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'occupied');
    occupy(w, property, unit, addMember(w, property, RESIDENT));
    const k = key();
    value(await post(w, property, unit, {}, k));
    const replay = value(await post(w, property, unit, {}, k));
    expect(replay.replayed).toBe(true);
    expect(replay.body.billTo?.name).toBe(RESIDENT);
    const { rows } = await db.superPool.query<{ response: unknown }>(
      `SELECT response FROM receivables.idempotency_key WHERE tenant_id = $1 AND key LIKE $2`,
      [w.tenant, `%${k}`],
    );
    expect(rows.length).toBe(1);
    expect(JSON.stringify(rows[0]?.response).includes(RESIDENT)).toBe(false);
  });
});

describe('BR-MNY-04 / ADR-0015 one account under concurrency', () => {
  it('BR-MNY-04 @concurrency: 20 parallel postings to one account keep the ledger sequence and the cached balance consistent', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const results = await Promise.all(Array.from({ length: 20 }, () => post(w, property, unit)));
    expect(results.every((r) => r.ok)).toBe(true);
    const account = await accountOf(property, unit);
    const ledger = await ledgerOf(account!.id);
    expect(ledger.map((e) => Number(e.seq))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(account!.ledger_seq).toBe(20n);
    expect(account!.balance_minor).toBe(20n * 118_000n);
    expect(ledger.at(-1)?.balance_after).toBe(20n * 118_000n);
    const recomputed = value(
      recomputeLedger(ledger.map((e) => ({ balanceDelta: e.balance_delta, advanceDelta: e.advance_delta }))),
    );
    expect(recomputed.balance).toBe(account!.balance_minor);
  });
});

describe('BR-MNY-05 / ADR-0015 numbering under concurrency', () => {
  it('BR-MNY-05 @concurrency: 50 parallel postings on one series give 1 to 50, no gap and no duplicate', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const units = Array.from({ length: 50 }, () => addUnit(w, property));
    const results = await Promise.all(units.map((u) => post(w, property, u)));
    expect(results.every((r) => r.ok)).toBe(true);
    const rows = await invoicesOf(property);
    const sequences = rows.map((r) => r.sequence_no).sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(sequences).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect((await seriesOf(property, 2026))[0]?.next_number).toBe(51);
  });

  it('BR-MNY-05 @concurrency: 50 parallel postings with injected rollbacks keep the committed numbers consecutive', async () => {
    const inner = new PgReceivablesUnitOfWork({
      pool: db.appPool,
      kek: AUDIT_KEY,
      ids,
      clock: { now: () => new Date(`${IST_DAY}+05:30`) },
    });
    let calls = 0;
    // Armed only once the property exists: the entity's own creation writes an outbox event too.
    let armed = false;
    const flaky: ReceivablesUnitOfWork = {
      snapshot: (scope, fn) => inner.snapshot(scope, fn),
      storedIdempotency: (scope, actor, k) => inner.storedIdempotency(scope, actor, k),
      billingPropertyIds: (tenantId) => inner.billingPropertyIds(tenantId),
      stalePostingRuns: (tenantId, updatedBefore) => inner.stalePostingRuns(tenantId, updatedBefore),
      run: (scope, fn) =>
        inner.run(scope, (tx) =>
          fn({
            ...tx,
            outbox: {
              append: async (event) => {
                if (armed) calls += 1;
                // Every other posting fails after its number was taken, so its transaction rolls back.
                if (armed && calls % 2 === 1) throw new Error('injected failure after numbering');
                await tx.outbox.append(event);
              },
            },
          }),
        ),
    };
    const w = makeWorld(db, IST_DAY, { uow: flaky });
    const property = await readyProperty(w);
    armed = true;
    const units = Array.from({ length: 50 }, () => addUnit(w, property));
    const outcomes = await Promise.allSettled(units.map((u) => post(w, property, u)));
    const committed = outcomes.filter((o) => o.status === 'fulfilled' && o.value.ok).length;
    expect(committed).toBeGreaterThan(0);
    const rows = await invoicesOf(property);
    expect(rows).toHaveLength(committed);
    const sequences = rows.map((r) => r.sequence_no).sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(sequences).toEqual(Array.from({ length: committed }, (_, i) => i + 1));
    expect((await seriesOf(property, 2026))[0]?.next_number).toBe(committed + 1);
  });

  it('ADR-0015 addendum B @concurrency: 20 parallel first postings of a new financial year open one series row and number from 1', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    w.setTime('2027-04-02T10:00:00');
    const units = Array.from({ length: 20 }, () => addUnit(w, property));
    const results = await Promise.all(units.map((u) => post(w, property, u)));
    expect(results.every((r) => r.ok)).toBe(true);
    const series = await seriesOf(property, 2027);
    expect(series).toHaveLength(1);
    const rows = await invoicesOf(property);
    const numbers = rows
      .filter((r) => r.number?.startsWith('INV/2728/'))
      .map((r) => r.sequence_no)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(series[0]?.next_number).toBe(21);
  });

  it('OQ-84: the first posting of a new financial year opens the series with the latest prefix, starting at 1', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    w.setTime('2027-04-02T10:00:00');
    const r = value(await post(w, property, unit));
    expect(r.body.number).toBe('INV/2728/000001');
    const series = await seriesOf(property, 2027);
    expect(series[0]?.prefix).toBe('INV');
  });

  it('BR-MNY-05 @concurrency: 30 requests over the eight pooled connections all complete with consecutive numbers', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const units = Array.from({ length: 30 }, () => addUnit(w, property));
    const results = await Promise.all(units.map((u) => post(w, property, u)));
    expect(results.every((r) => r.ok)).toBe(true);
    const sequences = (await invoicesOf(property)).map((r) => r.sequence_no).sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(sequences).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });
});

describe('BR-MNY-03 / ADR-0015 lock order: deadlocks, the gate and the series', () => {
  it('ADR-0015 @concurrency: postings naming overlapping account sets in reverse request order do not deadlock', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const a = addUnit(w, property);
    const b = addUnit(w, property);
    const ctx: PostingContext = {
      tenantId: w.tenant,
      propertyId: property,
      timezone: 'Asia/Kolkata',
      actor: w.admin,
      meta: w.meta,
      ids,
      clock: { now: () => new Date(`${IST_DAY}+05:30`) },
    };
    const draft = (unitId: string) => ({
      party: { kind: 'unit' as const, id: unitId },
      lines: [{ description: 'X', hsnSac: null, taxRateBp: 0n, amountMinor: 100n }],
      billTo: null,
    });
    const runs = Array.from({ length: 10 }, (_, i) =>
      w.deps.uow.run({ tenantId: w.tenant, propertyId: property, userId: w.admin.userId }, (tx) =>
        postInvoices(tx, ctx, i % 2 === 0 ? [draft(a), draft(b)] : [draft(b), draft(a)]),
      ),
    );
    const settled = await Promise.allSettled(runs);
    expect(settled.every((s) => s.status === 'fulfilled')).toBe(true);
    expect(await invoicesOf(property)).toHaveLength(20);
  });

  it('ADR-0015 @concurrency: an entity change racing a posting: exactly one takes effect, never both', async () => {
    for (let round = 0; round < 8; round++) {
      const w = makeWorld(db, IST_DAY);
      const property = await readyProperty(w);
      const unit = addUnit(w, property);
      const [entity] = await db.superPool
        .query<{ id: string; version: number }>(
          `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1`,
          [property],
        )
        .then((r) => [r.rows[0]]);
      const [posted, changed] = await Promise.all([
        post(w, property, unit),
        w.create(property, {
          replacesEntityId: entity!.id,
          replacesVersion: entity!.version,
          legalName: 'Synthetic Successor Trust',
        }),
      ]);
      const invoices = (await invoicesOf(property)).length;
      if (posted.ok) {
        expect(changed.ok).toBe(false);
        if (!changed.ok) expect(changed.error.code).toBe('ENTITY_CHANGE_BLOCKED');
        expect(invoices).toBe(1);
      } else {
        expect(changed.ok).toBe(true);
        if (!posted.ok) expect(posted.error.code).toBe('ENTITY_CHANGE_PENDING');
        expect(invoices).toBe(0);
      }
    }
  });

  it('OQ-68 @concurrency: a series edit racing the first use is applied before the number, or refused with NUMBER_SERIES_IN_USE', async () => {
    for (let round = 0; round < 8; round++) {
      const w = makeWorld(db, IST_DAY);
      const property = await readyProperty(w);
      const unit = addUnit(w, property);
      const [series] = await seriesOf(property, 2026);
      const [posted, edited] = await Promise.all([
        post(w, property, unit),
        w.svc.series.update(w.admin, property, series!.id, { prefix: 'BILL' }, 1, w.meta),
      ]);
      const [row] = await invoicesOf(property);
      if (edited.ok) {
        expect(row?.number?.startsWith('BILL/')).toBe(true);
      } else {
        // OQ-339: when the posting wins it also moves the series version, so the edit's version 1 is stale and
        // answers VERSION_CONFLICT exactly (ADM-04 QA rule); a current version after first use is NUMBER_SERIES_IN_USE.
        expect(['NUMBER_SERIES_IN_USE', 'VERSION_CONFLICT']).toContain(edited.error.code);
        expect(posted.ok).toBe(true);
        expect(row?.number?.startsWith('INV/')).toBe(true);
      }
    }
  });

  it('BR-MNY-05 @concurrency: a posting that waits on a locked account gets 409 CONFLICT within the lock timeout, not a 500', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    value(await post(w, property, unit));
    const account = await accountOf(property, unit);
    const holder = await db.superPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM receivables.billable_account WHERE id = $1 FOR UPDATE`, [account!.id]);
      const waiting = w.svc.invoices.create(
        w.admin,
        property,
        { target: { unitId: unit }, lines: [{ ...LINE }] },
        { key: key(), requestHash: 'w' },
        w.meta,
      );
      await untilLockWait('billable_account');
      const outcome = await waiting;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.error.code).toBe('CONFLICT');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  }, 30_000);
});

/** Waits until a backend is blocked on a row lock of `table` (pg_stat_activity), never by sleeping for a fixed time. */
async function untilLockWait(table: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock' AND query ILIKE $1 AND query ILIKE '%for update%'`,
      [`%${table}%`],
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    if (Date.now() > deadline) throw new Error(`no backend waited on a FOR UPDATE of ${table}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('M1 / ADR-0015 addendum B: every bill-to is sealed before the first number is taken', () => {
  it('M1 @concurrency: two multi-draft postings that each create a new member key, racing, finish every round with no deadlock', async () => {
    for (let round = 0; round < 15; round++) {
      const w = makeWorld(db, IST_DAY);
      const property = await readyProperty(w);
      const [a, b, c, d] = [addUnit(w, property), addUnit(w, property), addUnit(w, property), addUnit(w, property)];
      const ctx: PostingContext = {
        tenantId: w.tenant,
        propertyId: property,
        timezone: 'Asia/Kolkata',
        actor: w.admin,
        meta: w.meta,
        ids,
        clock: { now: () => new Date(`${IST_DAY}+05:30`) },
      };
      const [memberX, memberY, memberZ] = [ids.next(), ids.next(), ids.next()];
      const draft = (unitId: string, memberId: string, name: string) => ({
        party: { kind: 'unit' as const, id: unitId },
        lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 0n, amountMinor: 100n }],
        billTo: { memberId, name },
      });
      // Each posting names one member the other does not hold yet, so each needs a key insert under the series lock
      // when the seal runs after the first number (the order the M1 defect had).
      const first = [draft(a!, memberX, 'Synthetic X'), draft(b!, memberY, 'Synthetic Y')];
      const second = [draft(c!, memberY, 'Synthetic Y'), draft(d!, memberZ, 'Synthetic Z')];
      const runs = [first, second].map((drafts) =>
        w.deps.uow.run({ tenantId: w.tenant, propertyId: property, userId: w.admin.userId }, (tx) =>
          postInvoices(tx, ctx, drafts),
        ),
      );
      const settled = await Promise.allSettled(runs);
      expect(
        settled.map((s) => (s.status === 'rejected' ? String(s.reason) : 'ok')),
        `round ${round}`,
      ).toEqual(['ok', 'ok']);
      const posted = await invoicesOf(property);
      expect(posted, `round ${round}`).toHaveLength(4);
      expect(
        posted.map((r) => r.sequence_no).sort((x, y) => (x ?? 0) - (y ?? 0)),
        `round ${round}`,
      ).toEqual([1, 2, 3, 4]);
    }
  }, 120_000);
});

describe('m5 / BIL-09: a database refusal of a fixed invoice is a 409 envelope, never a 500; an account write must hit its row', () => {
  it('m5: a change of a cancelled invoice refused by invoice_guard is 409 INVALID_STATE through the unit of work', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property);
    const scope = { tenantId: w.tenant, propertyId: property, userId: w.admin.userId };
    const ctx: PostingContext = {
      tenantId: w.tenant,
      propertyId: property,
      timezone: 'Asia/Kolkata',
      actor: w.admin,
      meta: w.meta,
      ids,
      clock: { now: () => new Date(`${IST_DAY}+05:30`) },
    };
    const [posted] = await w.deps.uow.run(scope, (tx) =>
      postInvoices(tx, ctx, [
        {
          party: { kind: 'unit' as const, id: unit },
          lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 0n, amountMinor: 100n }],
          billTo: null,
        },
      ]),
    );
    const invoiceId = posted!.invoice.id;
    await w.deps.uow.run(scope, async (tx) => {
      return cancelInvoice(tx, ctx, invoiceId, { reason: 'Original reason', version: 1 });
    });
    const refused = w.deps.uow.run(scope, async (tx) => {
      const row = await tx.invoices.get(invoiceId);
      return tx.invoices.update({ ...row!, cancelReason: 'Rewritten history' }, row!.version);
    });
    await expect(refused).rejects.toMatchObject({ error: { code: 'INVALID_STATE' } });
  });

  it('m5: advancing an account row that does not exist is an error, never a silent no-op', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const scope = { tenantId: w.tenant, propertyId: property, userId: w.admin.userId };
    await expect(
      w.deps.uow.run(scope, (tx) => tx.accounts.advance(ids.next(), { balance: 1n, advance: 0n, ledgerSeq: 1 })),
    ).rejects.toThrow(/account/);
  });
});

describe('m2 / OQ-78: the list opens bill-to names in a batch, one subject-key read per member', () => {
  it('m2: twelve invoices of one member are opened with one key read, and every name is right', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const units = Array.from({ length: 12 }, () => addUnit(w, property));
    const memberId = ids.next();
    const ctx: PostingContext = {
      tenantId: w.tenant,
      propertyId: property,
      timezone: 'Asia/Kolkata',
      actor: w.admin,
      meta: w.meta,
      ids,
      clock: { now: () => new Date(`${IST_DAY}+05:30`) },
    };
    const scope = { tenantId: w.tenant, propertyId: property, userId: w.admin.userId };
    await w.deps.uow.run(scope, (tx) =>
      postInvoices(
        tx,
        ctx,
        units.map((unitId) => ({
          party: { kind: 'unit' as const, id: unitId },
          lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 0n, amountMinor: 100n }],
          billTo: { memberId, name: 'Synthetic Batch Member' },
        })),
      ),
    );
    const rows = await invoicesOf(property);
    expect(rows).toHaveLength(12);
    const client = await db.superPool.connect();
    let keyReads = 0;
    const counted = new Proxy(client, {
      get(target, prop) {
        if (prop === 'query')
          return (...args: unknown[]) => {
            if (String(args[0]).includes('pii_subject_key')) keyReads += 1;
            return (target.query as (...a: unknown[]) => unknown).apply(target, args);
          };
        return Reflect.get(target, prop) as unknown;
      },
    });
    try {
      const seal = new SubjectBillToSeal(counted, AUDIT_KEY, w.tenant);
      const names = await seal.openMany(
        rows
          .filter((r) => r.bill_to_member_id && r.bill_to_sealed)
          .map((r) => ({
            memberId: r.bill_to_member_id!,
            sealed: r.bill_to_sealed!.toString('base64'),
            labelId: r.id,
          })),
      );
      expect(names.size).toBe(12);
      expect([...names.values()].every((n) => n === 'Synthetic Batch Member')).toBe(true);
      expect(keyReads, 'one subject-key read for the member, not one per invoice').toBe(1);
    } finally {
      client.release();
    }
  });
});

describe('M4 / ADR-0015 / OQ-02: the series kind comes from the invoice source; a batch mixing both is refused; an opening invoice is untaxed', () => {
  it('M4: a batch that mixes an opening draft with an ad-hoc draft is INVALID_STATE, and nothing is written', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const a = addUnit(w, property);
    const b = addUnit(w, property);
    const scope = { tenantId: w.tenant, propertyId: property, userId: w.admin.userId };
    const ctx: PostingContext = {
      tenantId: w.tenant,
      propertyId: property,
      timezone: 'Asia/Kolkata',
      actor: w.admin,
      meta: w.meta,
      ids,
      clock: { now: () => new Date(`${IST_DAY}+05:30`) },
    };
    const line = [{ description: 'Opening', hsnSac: null, taxRateBp: 0n, amountMinor: 100n }];
    const mixed = w.deps.uow.run(scope, (tx) =>
      postInvoices(tx, ctx, [
        { party: { kind: 'unit' as const, id: a }, lines: line, billTo: null, source: 'opening' },
        { party: { kind: 'unit' as const, id: b }, lines: line, billTo: null },
      ]),
    );
    await expect(mixed).rejects.toMatchObject({ error: { code: 'INVALID_STATE' } });
    const { rows } = await db.superPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
      [property],
    );
    expect(rows[0]!.n).toBe('0');
  });

  it('M4: a CHECK refuses an opening invoice that carries tax, even with the guard triggers switched off', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const a = addUnit(w, property);
    const scope = { tenantId: w.tenant, propertyId: property, userId: w.admin.userId };
    const ctx: PostingContext = {
      tenantId: w.tenant,
      propertyId: property,
      timezone: 'Asia/Kolkata',
      actor: w.admin,
      meta: w.meta,
      ids,
      clock: { now: () => new Date(`${IST_DAY}+05:30`) },
    };
    const posted = await w.deps.uow.run(scope, (tx) =>
      postInvoices(tx, ctx, [
        {
          party: { kind: 'unit' as const, id: a },
          lines: [{ description: 'Opening', hsnSac: null, taxRateBp: 0n, amountMinor: 100n }],
          billTo: null,
          source: 'opening',
        },
      ]),
    );
    const client = await db.superPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await expect(
        client.query(`UPDATE receivables.invoice SET tax_minor = 1, total_minor = total_minor + 1 WHERE id = $1`, [
          posted[0]!.invoice.id,
        ]),
      ).rejects.toMatchObject({ code: '23514', constraint: 'invoice_opening_untaxed' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('BIL-07 / BR-BIL-03 an invoice shows the unit as it was at posting', () => {
  it('BR-BIL-03: a posted invoice carries the unit code of its posting, and a later rename changes no posted invoice', async () => {
    const w = makeWorld(db, IST_DAY);
    const property = await readyProperty(w);
    const unit = addUnit(w, property, 'occupied', 'A-101');
    const r = value(await post(w, property, unit));
    const labelOf = async (id: string) =>
      (
        await db.superPool.query<{ unit_label: string | null }>(
          `SELECT unit_label FROM receivables.invoice WHERE id = $1`,
          [id],
        )
      ).rows[0]?.unit_label;
    expect(await labelOf(r.body.id)).toBe('A-101');

    // The registry renames the unit after posting: the posted invoice keeps the label it was posted with (BR-BIL-03).
    const registered = w.parties.unitRows.find((u) => u.id === unit);
    if (!registered) throw new Error('the synthetic unit is missing');
    registered.code = 'B-202';
    expect(await labelOf(r.body.id)).toBe('A-101');
  });
});
