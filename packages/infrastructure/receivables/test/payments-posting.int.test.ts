import { PaymentService, type RecordOfflinePaymentInput } from '@propsquare/application-receivables';
import { InvoiceReconciliation } from '@propsquare/application-receivables/system-entry';
import { recomputeLedger } from '@propsquare/domain-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 2 posting of offline payments over PostgreSQL as ps_app with RLS (PAY-04, PAY-06, BR-PAY-04, BR-PAY-06, BR-PAY-07,
 * BR-PAY-08, RCT-01, RCT-02, BR-MNY-03, BR-MNY-04, BR-MNY-05, BR-BIL-05, BR-BIL-08, OQ-07, OQ-71, OQ-105, OQ-106, OQ-114;
 * ADR-0007, ADR-0008, ADR-0011, ADR-0015). Every money assertion reads the database back as the superuser. Concurrency tests are
 * named @concurrency and isolation tests @isolation.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-23T10:00:00';
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const tokens = new ReceiptTokenVault(RECEIVABLES_KEY);
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
let keySeq = 0;
const key = () => `pay-${ids.next()}-${++keySeq}`;
const idem = (k = key()) => ({ key: k, requestHash: `h-${k}` });

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly unit: string;
  readonly svc: PaymentService;
  readonly staff: (role: 'ACCOUNTANT' | 'FRONT_DESK' | 'PROPERTY_MANAGER' | 'AUDITOR') => Actor;
}

async function fixture(w: TestWorld = makeWorld(db, IST_DAY)): Promise<Fixture> {
  const property = w.property();
  value(await w.create(property));
  const unit = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant' });
  return {
    w,
    property,
    unit,
    svc: new PaymentService(w.deps, tokens, noFacts),
    staff: (role) => w.actor(role, property),
  };
}

async function invoice(f: Fixture, unit = f.unit) {
  const k = key();
  return value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      { target: { unitId: unit }, lines: [{ ...LINE }] },
      { key: k, requestHash: `h-${k}` },
      f.w.meta,
    ),
  ).body;
}

const accountId = async (property: string, unit: string) =>
  (
    await db.superPool.query<{ id: string }>(
      `SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`,
      [property, unit],
    )
  ).rows[0]!.id;

const input = (account: string, over: Partial<RecordOfflinePaymentInput> = {}): RecordOfflinePaymentInput => ({
  accountId: account,
  mode: 'cash',
  amountMinor: 50_000n,
  paymentDate: '2026-11-23' as LocalDate,
  reference: null,
  bankName: null,
  allocations: null,
  ...over,
});

const record = (f: Fixture, actor: Actor, i: RecordOfflinePaymentInput, k = idem()) =>
  f.svc.recordOffline(actor, f.property, i, k, f.w.meta);

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[]) {
  return (await db.superPool.query(text, params)).rows as T[];
}

/** BR-MNY-04 / BR-MNY-05 read back as the superuser: caches equal the ledger; receipt numbers are 1..n per series. */
async function expectBooks(property: string, label: string) {
  const accounts = await rows<{ id: string; balance: string; advance: string }>(
    `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
      WHERE property_id = $1`,
    [property],
  );
  for (const a of accounts) {
    const ledger = await rows<{ balance_delta: bigint; advance_delta: bigint }>(
      `SELECT balance_delta, advance_delta FROM receivables.ledger_entry WHERE account_id = $1 ORDER BY seq`,
      [a.id],
    );
    const sum = recomputeLedger(ledger.map((l) => ({ balanceDelta: l.balance_delta, advanceDelta: l.advance_delta })));
    expect(sum.ok, label).toBe(true);
    if (sum.ok) {
      expect(String(sum.value.balance), `${label}: balance of ${a.id}`).toBe(a.balance);
      expect(String(sum.value.advance), `${label}: advance of ${a.id}`).toBe(a.advance);
    }
    // OQ-71: advance equals the live lot remainders; dues equal open invoices less what is paid.
    const [lots] = await rows<{ n: string }>(
      `SELECT COALESCE(sum(l.original_minor - COALESCE((SELECT sum(c.amount_minor) FROM receivables.credit_application c
                                                      WHERE c.lot_id = l.id), 0)), 0)::text AS n
         FROM receivables.advance_credit l WHERE l.account_id = $1`,
      [a.id],
    );
    expect(lots!.n, `${label}: lots of ${a.id}`).toBe(a.advance);
    const [dues] = await rows<{ n: string }>(
      `SELECT COALESCE(sum(total_minor - amount_paid_minor), 0)::text AS n FROM receivables.invoice
        WHERE account_id = $1 AND status <> 'cancelled'`,
      [a.id],
    );
    expect(dues!.n, `${label}: dues of ${a.id}`).toBe(a.balance);
  }
  // Every invoice's paid amount is its payment allocations plus its net credit (OQ-114: invoice level is the truth).
  const paid = await rows<{ id: string; paid: string; settled: string }>(
    `SELECT i.id, i.amount_paid_minor::text AS paid,
            (COALESCE((SELECT sum(a.amount_minor) FROM receivables.payment_allocation a WHERE a.invoice_id = i.id AND NOT a.provisional), 0)
           + COALESCE((SELECT sum(c.amount_minor) FROM receivables.credit_application c WHERE c.invoice_id = i.id), 0))::text AS settled
       FROM receivables.invoice i WHERE i.property_id = $1`,
    [property],
  );
  for (const i of paid) expect(i.paid, `${label}: invoice ${i.id} settled`).toBe(i.settled);
  // OQ-114: each allocation's line breakdown sums to it.
  const lines = await rows<{ id: string; amount: string; lines: string }>(
    `SELECT a.id, a.amount_minor::text AS amount,
            COALESCE((SELECT sum((x->>'amountMinor')::bigint) FROM jsonb_array_elements(a.line_breakdown) x), 0)::text AS lines
       FROM receivables.payment_allocation a WHERE a.property_id = $1`,
    [property],
  );
  for (const l of lines) expect(l.lines, `${label}: allocation ${l.id} breakdown`).toBe(l.amount);
  // BR-MNY-05: receipt numbers are 1..n per series, next_number is n + 1.
  const series = await rows<{ id: string; next_number: number; n: string; mx: string | null; d: string }>(
    `SELECT s.id, s.next_number, count(r.id)::text AS n, max(r.sequence_no)::text AS mx, count(DISTINCT r.sequence_no)::text AS d
       FROM receivables.number_series s LEFT JOIN receivables.receipt r ON r.number_series_id = s.id
      WHERE s.property_id = $1 AND s.series = 'receipt' GROUP BY s.id, s.next_number`,
    [property],
  );
  for (const s of series) {
    expect(s.d, `${label}: no duplicate receipt number`).toBe(s.n);
    expect(s.mx ?? '0', `${label}: receipts gapless`).toBe(s.n);
    expect(String(s.next_number), `${label}: next receipt number`).toBe(String(Number(s.n) + 1));
  }
  // BR-PAY-08: exactly one receipt per posted payment, none for a pending or rejected one.
  const [one] = await rows<{ bad: string }>(
    `SELECT count(*)::text AS bad FROM receivables.payment p
      WHERE p.property_id = $1 AND (
        (p.state = 'success' AND (SELECT count(*) FROM receivables.receipt r WHERE r.payment_id = p.id) <> 1)
        OR (p.state IN ('pending_confirmation', 'rejected') AND EXISTS (SELECT 1 FROM receivables.receipt r WHERE r.payment_id = p.id)))`,
    [property],
  );
  expect(one!.bad, `${label}: one receipt per posted payment (BR-PAY-08)`).toBe('0');
}

describe('PAY-04 / BR-PAY-04 / RCT-01 an offline payment posts at once with its receipt', () => {
  it('BR-PAY-04 / RCT-02: cash by an accountant pays the oldest invoice, part-pays the next, writes one ledger row and receipt RCT/2627/000001', async () => {
    const f = await fixture();
    const first = await invoice(f);
    const second = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 150_000n })));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      state: 'success',
      amountMinor: 150_000,
      allocatedMinor: 150_000,
      advanceMinor: 0,
      allocations: [
        { invoiceId: first.id, amountMinor: 118_000 },
        { invoiceId: second.id, amountMinor: 32_000 },
      ],
      receipt: { number: 'RCT/2627/000001', state: 'issued' },
    });
    const inv = await rows<{ id: string; status: string; amount_paid_minor: bigint }>(
      `SELECT id, status, amount_paid_minor FROM receivables.invoice WHERE property_id = $1 ORDER BY sequence_no`,
      [f.property],
    );
    expect(inv.map((i) => [i.status, i.amount_paid_minor])).toEqual([
      ['paid', 118_000n],
      ['partially_paid', 32_000n],
    ]);
    const ledger = await rows<{ entry_type: string; ref_type: string; balance_delta: bigint; advance_delta: bigint }>(
      `SELECT entry_type, ref_type, balance_delta, advance_delta FROM receivables.ledger_entry WHERE account_id = $1 ORDER BY seq`,
      [account],
    );
    expect(ledger.at(-1)).toEqual({
      entry_type: 'payment_received',
      ref_type: 'payment',
      balance_delta: -150_000n,
      advance_delta: 0n,
    });
    const events = await rows<{ type: string; payload: Record<string, unknown> }>(
      `SELECT type, payload FROM receivables.outbox_event WHERE property_id = $1 AND type LIKE 'receivables.%' AND
         (type LIKE 'receivables.payment.%' OR type LIKE 'receivables.receipt.%') ORDER BY occurred_at, id`,
      [f.property],
    );
    expect(events.map((e) => e.type)).toEqual(['receivables.payment.succeeded.v1', 'receivables.receipt.issued.v1']);
    expect(JSON.stringify(events)).not.toContain('RCT/2627');
    await expectBooks(f.property, 'posted at once');
  });

  it('OQ-71 / BR-BIL-05: an overpayment becomes a payment_overpayment lot that the next invoice applies', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 130_000n, mode: 'upi' })));
    expect(r.body).toMatchObject({ allocatedMinor: 118_000, advanceMinor: 12_000 });
    const lots = await rows<{ origin: string; original_minor: bigint; ref_type: string }>(
      `SELECT origin, original_minor, ref_type FROM receivables.advance_credit WHERE account_id = $1`,
      [account],
    );
    expect(lots).toEqual([{ origin: 'payment_overpayment', original_minor: 12_000n, ref_type: 'payment' }]);
    const next = await invoice(f);
    expect(next.amountPaidMinor).toBe(12_000);
    expect(next.status).toBe('partially_paid');
    await expectBooks(f.property, 'overpayment applied');
  });

  it('OQ-71: a payment with nothing open is all advance, still with a receipt', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 118_000n })));
    const r = value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 5_000n })));
    expect(r.body).toMatchObject({ allocatedMinor: 0, advanceMinor: 5_000, receipt: { number: 'RCT/2627/000002' } });
    await expectBooks(f.property, 'all advance');
  });

  it('PAY-06 / OQ-114: a manual allocation settles the named invoice; the line breakdown sums to it', async () => {
    const f = await fixture();
    await invoice(f);
    const second = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(
      await record(
        f,
        f.staff('ACCOUNTANT'),
        input(account, { amountMinor: 50_000n, allocations: [{ invoiceId: second.id, amountMinor: 40_000n }] }),
      ),
    );
    expect(r.body.allocations).toEqual([
      { invoiceId: second.id, amountMinor: 40_000, lines: [{ lineId: expect.any(String), amountMinor: 40_000 }] },
    ]);
    expect(r.body.advanceMinor).toBe(10_000);
    await expectBooks(f.property, 'manual');
  });

  it('PAY-06: a manual allocation above an invoice open amount, or to another account invoice, is VALIDATION_FAILED and writes nothing', async () => {
    const f = await fixture();
    const first = await invoice(f);
    const otherUnit = ids.next();
    f.w.parties.unitRows.push({ tenantId: f.w.tenant, propertyId: f.property, id: otherUnit, status: 'vacant' });
    const foreign = await invoice(f, otherUnit);
    const account = await accountId(f.property, f.unit);
    for (const allocations of [
      [{ invoiceId: first.id, amountMinor: 118_001n }],
      [{ invoiceId: foreign.id, amountMinor: 1_000n }],
    ]) {
      const r = await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 200_000n, allocations }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
    const [n] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.payment WHERE property_id = $1`,
      [f.property],
    );
    expect(n!.n).toBe('0');
  });

  it('ADR-0007: a repeated Idempotency-Key replays the first answer and posts once; another request with it is refused', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const k = idem();
    const a = value(await record(f, f.staff('ACCOUNTANT'), input(account), k));
    const actor = f.staff('ACCOUNTANT');
    const first = value(await record(f, actor, input(account), k));
    // A different actor's key is its own; the same actor repeats.
    const again = value(await record(f, actor, input(account), k));
    expect(again.replayed).toBe(true);
    expect(again.body.id).toBe(first.body.id);
    expect(a.body.id).not.toBe(first.body.id);
    const reuse = await record(f, actor, input(account, { amountMinor: 1n }), { key: k.key, requestHash: 'other' });
    expect(reuse.ok).toBe(false);
    if (!reuse.ok) expect(reuse.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    await expectBooks(f.property, 'replay');
  });

  it('ADR-0008: the receipt stores a 32-byte HMAC, unique per receipt, and no raw token', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    const r = await rows<{ len: number; d: string }>(
      `SELECT octet_length(token_hmac) AS len FROM receivables.receipt WHERE property_id = $1`,
      [f.property],
    );
    expect(r.map((x) => x.len)).toEqual([32, 32]);
    const [d] = await rows<{ d: string }>(
      `SELECT count(DISTINCT token_hmac)::text AS d FROM receivables.receipt WHERE property_id = $1`,
      [f.property],
    );
    expect(d!.d).toBe('2');
  });
});

describe('BR-PAY-06 / BR-PAY-07 / OQ-07 pending payments and decisions', () => {
  it('BR-PAY-07: front-desk cash above the limit waits: no allocation, ledger, lot, number or receipt; an accountant confirms and it posts', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const before = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE account_id = $1`,
      [account],
    );
    const fd = f.staff('FRONT_DESK');
    const r = value(await record(f, fd, input(account, { amountMinor: 2_000_001n })));
    expect(r.body).toMatchObject({
      state: 'pending_confirmation',
      receipt: null,
      allocations: [],
      approvals: [{ kind: 'cash_limit', decision: null }],
      approvalLimits: { cashLimitMinor: 2_000_000, backdateLimitDays: 30 },
    });
    const after = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE account_id = $1`,
      [account],
    );
    expect(after).toEqual(before);
    const [series] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.number_series WHERE property_id = $1 AND series = 'receipt'`,
      [f.property],
    );
    expect(series!.n).toBe('0');
    const confirmed = value(
      await f.svc.confirm(f.staff('ACCOUNTANT'), f.property, r.body.id, { version: r.body.version }, idem(), f.w.meta),
    );
    expect(confirmed.body).toMatchObject({
      state: 'success',
      approvals: [{ kind: 'cash_limit', decision: 'approved' }],
      receipt: { number: 'RCT/2627/000001' },
      allocatedMinor: 118_000,
      advanceMinor: 1_882_001,
    });
    await expectBooks(f.property, 'confirmed');
  });

  it('OQ-07: front-desk cash above the limit dated 31 days back needs both: the accountant confirms one, the property manager the other', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(
      await record(
        f,
        f.staff('FRONT_DESK'),
        input(account, { amountMinor: 2_500_000n, paymentDate: '2026-10-23' as LocalDate }),
      ),
    );
    expect(r.body.approvals.map((a) => a.kind)).toEqual(['cash_limit', 'backdate']);
    const one = value(
      await f.svc.confirm(f.staff('ACCOUNTANT'), f.property, r.body.id, { version: r.body.version }, idem(), f.w.meta),
    );
    expect(one.body.state).toBe('pending_confirmation');
    expect(one.body.receipt).toBeNull();
    const two = value(
      await f.svc.confirm(
        f.staff('PROPERTY_MANAGER'),
        f.property,
        r.body.id,
        { version: one.body.version },
        idem(),
        f.w.meta,
      ),
    );
    expect(two.body.state).toBe('success');
    expect(two.body.receipt?.number).toBe('RCT/2627/000001');
    await expectBooks(f.property, 'two approvals');
  });

  it('BR-PAY-06 / OQ-106: an accountant may not approve back-dating, and the recorder never approves their own payment', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const pm = f.staff('PROPERTY_MANAGER');
    const r = value(
      await record(f, pm, input(account, { paymentDate: '2026-10-01' as LocalDate, mode: 'bank_transfer' })),
    );
    expect(r.body.approvals.map((a) => a.kind)).toEqual(['backdate']);
    const acc = await f.svc.confirm(f.staff('ACCOUNTANT'), f.property, r.body.id, { version: 1 }, idem(), f.w.meta);
    expect(acc.ok).toBe(false);
    if (!acc.ok) expect(acc.error.code).toBe('FORBIDDEN');
    const self = await f.svc.confirm(pm, f.property, r.body.id, { version: 1 }, idem(), f.w.meta);
    expect(self.ok).toBe(false);
    if (!self.ok) expect(self.error.code).toBe('FORBIDDEN');
  });

  it('OQ-07: a rejection is terminal with its reason; no number is consumed; a later payment takes 000001', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, f.staff('FRONT_DESK'), input(account, { amountMinor: 3_000_000n })));
    const rejected = value(
      await f.svc.reject(
        f.staff('ACCOUNTANT'),
        f.property,
        r.body.id,
        { version: 1, reason: 'Cash not in the drawer' },
        f.w.meta,
      ),
    );
    expect(rejected).toMatchObject({
      state: 'rejected',
      receipt: null,
      approvals: [{ kind: 'cash_limit', decision: 'rejected', reason: 'Cash not in the drawer' }],
    });
    const again = await f.svc.confirm(f.staff('ACCOUNTANT'), f.property, r.body.id, { version: 2 }, idem(), f.w.meta);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe('INVALID_STATE');
    const later = value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    expect(later.body.receipt?.number).toBe('RCT/2627/000001');
    const audit = await rows<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit.audit_log WHERE action = 'receivables.payment.rejected' AND entity_id = $1`,
      [r.body.id],
    );
    expect(JSON.stringify(audit)).not.toContain('drawer');
    await expectBooks(f.property, 'rejected');
  });

  it('ADR-0007: a stale version is VERSION_CONFLICT and changes nothing', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, f.staff('FRONT_DESK'), input(account, { amountMinor: 3_000_000n })));
    const stale = await f.svc.confirm(f.staff('ACCOUNTANT'), f.property, r.body.id, { version: 9 }, idem(), f.w.meta);
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('VERSION_CONFLICT');
    const rej = await f.svc.reject(f.staff('ACCOUNTANT'), f.property, r.body.id, { version: 9, reason: 'x' }, f.w.meta);
    expect(rej.ok).toBe(false);
    if (!rej.ok) expect(rej.error.code).toBe('VERSION_CONFLICT');
  });

  it('ADR-0011: confirming a posted payment is INVALID_STATE', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    const c = await f.svc.confirm(f.staff('PROPERTY_MANAGER'), f.property, r.body.id, { version: 1 }, idem(), f.w.meta);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.error.code).toBe('INVALID_STATE');
  });
});

describe('BR-BIL-08 an invoice with a payment allocation is never cancelled', () => {
  it('BR-BIL-08: an invoice with a payment allocation is INVOICE_HAS_ALLOCATIONS', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 1_000n })));
    const k = key();
    const r = await f.w.svc.invoices.cancel(
      f.w.admin,
      f.property,
      inv.id,
      { reason: 'Billed in error', version: inv.version + 1 },
      { key: k, requestHash: `h-${k}` },
      f.w.meta,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVOICE_HAS_ALLOCATIONS');
  });

  it('BR-BIL-08 / OQ-114: a provisional allocation (a cheque before clearance, slice 3) blocks the cancellation although nothing is paid', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    // A posted cheque-like payment written directly, with a provisional allocation that leaves amount_paid at zero (OQ-05).
    const payment = ids.next();
    const entity = (
      await rows<{ id: string }>(`SELECT id FROM receivables.collecting_entity WHERE property_id = $1`, [f.property])
    )[0]!.id;
    // I5 slice 3 fix pass (0061, architect m5): a received cheque row carries its number, date and credit-on-receipt snapshot.
    await db.superPool.query(
      `INSERT INTO receivables.payment (id, tenant_id, property_id, account_id, collecting_entity_id, channel, mode, state,
         amount_minor, payment_date, recorded_by, posted_at, cheque_number, cheque_date, credit_on_receipt)
       VALUES ($1,$2,$3,$4,$5,'offline','cheque','received',1000,'2026-11-23',$6, now(), '000001', '2026-11-23', false)`,
      [payment, f.w.tenant, f.property, account, entity, ids.next()],
    );
    await db.superPool.query(
      `INSERT INTO receivables.payment_allocation (id, tenant_id, property_id, account_id, payment_id, invoice_id, amount_minor,
         line_breakdown, provisional) VALUES ($1,$2,$3,$4,$5,$6,1000,'[]'::jsonb,true)`,
      [ids.next(), f.w.tenant, f.property, account, payment, inv.id],
    );
    const k = key();
    const r = await f.w.svc.invoices.cancel(
      f.w.admin,
      f.property,
      inv.id,
      { reason: 'Billed in error', version: inv.version },
      { key: k, requestHash: `h-${k}` },
      f.w.meta,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVOICE_HAS_ALLOCATIONS');
  });
});

describe('R-01 / BR-MNY-04 the reconciliation agrees with the payment postings', () => {
  it('BR-MNY-04 / BR-MNY-05: after payments, a pending and a rejection, the nightly check writes no finding', async () => {
    const f = await fixture();
    await invoice(f);
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 150_000n })));
    value(await record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 100_000n })));
    const pending = value(await record(f, f.staff('FRONT_DESK'), input(account, { amountMinor: 2_500_000n })));
    value(
      await f.svc.reject(f.staff('ACCOUNTANT'), f.property, pending.body.id, { version: 1, reason: 'Wrong' }, f.w.meta),
    );
    const alerts: string[] = [];
    const check = new InvoiceReconciliation({
      uow: f.w.deps.uow,
      ids,
      clock: f.w.deps.clock,
      properties: f.w.deps.properties,
      alerts: { alert: (name: string) => alerts.push(name) },
    });
    expect(await check.checkProperty(f.w.tenant, f.property, ids.next())).toBe(0);
    expect(alerts).toEqual([]);
    await expectBooks(f.property, 'reconciled');
  });
});

describe('RCT-02 / BR-MNY-05 concurrency', () => {
  /** A write that met a held lock (lock_timeout, ADR-0015 B) answers 409 CONFLICT and may be retried with its key. */
  async function retried<T extends { ok: boolean }>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const r = await run();
      if (r.ok || (r as { error?: { code?: string } }).error?.code !== 'CONFLICT') return r;
    }
    throw new Error('still contended after 20 attempts');
  }

  it('RCT-02 @concurrency: 20 payments posted concurrently in one property take 20 consecutive receipt numbers, no gap, no duplicate, ledger equals cache', async () => {
    const f = await fixture();
    const units = Array.from({ length: 20 }, () => {
      const id = ids.next();
      f.w.parties.unitRows.push({ tenantId: f.w.tenant, propertyId: f.property, id, status: 'vacant' });
      return id;
    });
    for (const u of units) await invoice(f, u);
    const accounts = await Promise.all(units.map((u) => accountId(f.property, u)));
    const actor = f.staff('ACCOUNTANT');
    const results = await Promise.all(
      accounts.map((a, i) => {
        const k = idem();
        return retried(() => record(f, actor, input(a, { amountMinor: BigInt(10_000 + i) }), k));
      }),
    );
    for (const r of results) expect(r.ok, JSON.stringify(r)).toBe(true);
    const numbers = (
      await rows<{ sequence_no: number }>(
        `SELECT sequence_no FROM receivables.receipt WHERE property_id = $1 ORDER BY sequence_no`,
        [f.property],
      )
    ).map((r) => r.sequence_no);
    expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    await expectBooks(f.property, '20 concurrent');
  }, 120_000);

  it('RCT-02 @concurrency: 10 payments on one account at once serialise on the account and number 1..10', async () => {
    const f = await fixture();
    for (let i = 0; i < 3; i++) await invoice(f);
    const account = await accountId(f.property, f.unit);
    const actor = f.staff('ACCOUNTANT');
    const results = await Promise.all(
      Array.from({ length: 10 }, () => {
        const k = idem();
        return retried(() => record(f, actor, input(account, { amountMinor: 40_000n }), k));
      }),
    );
    for (const r of results) expect(r.ok, JSON.stringify(r)).toBe(true);
    await expectBooks(f.property, '10 on one account');
  }, 120_000);

  it('BR-BIL-08 @concurrency: a payment and a cancellation of the same invoice race: one of them wins and the books balance', async () => {
    for (let round = 0; round < 5; round++) {
      const f = await fixture();
      const inv = await invoice(f);
      const account = await accountId(f.property, f.unit);
      const k = key();
      const [paid, cancelled] = await Promise.all([
        retried(() =>
          record(f, f.staff('ACCOUNTANT'), input(account, { amountMinor: 50_000n }), {
            key: `p-${k}`,
            requestHash: 'p',
          }),
        ),
        retried(() =>
          f.w.svc.invoices.cancel(
            f.w.admin,
            f.property,
            inv.id,
            { reason: 'Billed in error', version: inv.version },
            { key: `c-${k}`, requestHash: 'c' },
            f.w.meta,
          ),
        ),
      ]);
      expect(paid.ok, JSON.stringify(paid)).toBe(true);
      const [state] = await rows<{ status: string; amount_paid_minor: bigint }>(
        `SELECT status, amount_paid_minor FROM receivables.invoice WHERE id = $1`,
        [inv.id],
      );
      if (cancelled.ok) {
        expect(state!.status).toBe('cancelled');
        expect(state!.amount_paid_minor).toBe(0n);
      } else {
        // The payment moved the invoice first: its version is stale, or its allocation refuses the cancellation (BR-BIL-08).
        expect(['INVOICE_HAS_ALLOCATIONS', 'VERSION_CONFLICT']).toContain(
          (cancelled as unknown as { error: { code: string } }).error.code,
        );
        expect(state!.amount_paid_minor).toBe(50_000n);
      }
      await expectBooks(f.property, `race ${round}`);
    }
  }, 120_000);

  it('BR-MNY-04 @concurrency: payments and ad-hoc invoices on one account at once keep the ledger equal to the cache', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const actor = f.staff('ACCOUNTANT');
    await Promise.all([
      ...Array.from({ length: 5 }, () => {
        const k = idem();
        return retried(() => record(f, actor, input(account, { amountMinor: 70_000n }), k));
      }),
      ...Array.from({ length: 5 }, () => {
        const k = key();
        return retried(() =>
          f.w.svc.invoices.create(
            f.w.admin,
            f.property,
            { target: { unitId: f.unit }, lines: [{ ...LINE }] },
            { key: k, requestHash: `h-${k}` },
            f.w.meta,
          ),
        );
      }),
    ]);
    await expectBooks(f.property, 'payments and invoices');
  }, 120_000);
});

describe('NFR-08 / BR-ACC-01 isolation', () => {
  it('NFR-08 @isolation: another tenant and another property of the same tenant read no payment or receipt of this one (404)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, f.staff('ACCOUNTANT'), input(account)));
    const other = await fixture();
    const foreign = await other.svc.get(other.w.admin, f.property, r.body.id, other.w.meta);
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.error.code).toBe('NOT_FOUND');
    const sibling = f.w.property();
    value(await f.w.create(sibling));
    const inSibling = await f.svc.get(f.w.admin, sibling, r.body.id, f.w.meta);
    expect(inSibling.ok).toBe(false);
    if (!inSibling.ok) expect(inSibling.error.code).toBe('NOT_FOUND');
    const receipt = await f.svc.getReceipt(f.w.admin, sibling, r.body.receipt!.id, f.w.meta);
    expect(receipt.ok).toBe(false);
    if (!receipt.ok) expect(receipt.error.code).toBe('NOT_FOUND');
    // A payment recorded against an account of another property is a 404 as well.
    const crossed = await record(f, f.w.admin, input(account), idem());
    expect(crossed.ok).toBe(true);
    const wrong = await f.svc.recordOffline(f.w.admin, sibling, input(account), idem(), f.w.meta);
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.error.code).toBe('NOT_FOUND');
  });

  it('RCT-02 / OQ-01: two properties under one tax registration take different receipt prefixes, each from 000001', async () => {
    const w = makeWorld(db, IST_DAY);
    const a = await fixture(w);
    const b = await fixture(w);
    await invoice(a);
    await invoice(b);
    const ra = value(await record(a, a.w.admin, input(await accountId(a.property, a.unit))));
    const rb = value(await record(b, b.w.admin, input(await accountId(b.property, b.unit))));
    expect(ra.body.receipt?.number).toBe('RCT/2627/000001');
    expect(rb.body.receipt?.number).toBe('RCT2/2627/000001');
  });
});
