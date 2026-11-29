import {
  CollectingEntityService,
  PaymentService,
  PaymentSettingsService,
  type RecordOfflinePaymentInput,
} from '@propsquare/application-receivables';
import { InvoiceReconciliation } from '@propsquare/application-receivables/system-entry';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { BANK, makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 5 over PostgreSQL as ps_app with RLS (PAY-07, OQ-07, RCT-02, RCT-06, BR-PAY-08, BR-MNY-03 to 05, PAY-02, BR-BIL-05,
 * BR-BIL-08, OQ-62, OQ-126; ADR-0011, ADR-0015 addenda E and F; migration 0070): a reversal is requested with a reason, approved
 * by a property manager or a tenant administrator (never the requester) and posted in one transaction: exact reversal rows, the
 * invoices reopened through the invoice machine, the lot (and the credit it gave later invoices, newest first) reversed, one
 * `payment_reversed` ledger row, the receipt cancelled keeping its number, the two outbox events. Partial payment and advance
 * (PAY-02, BR-BIL-05) proved against the ledger. The database guards of 0070. BR-MNY-04 and the reconciliation after every
 * scenario. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-23T10:00:00';
const TODAY = '2026-11-23' as LocalDate;
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vault = new ReceiptTokenVault(RECEIVABLES_KEY);
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
let keySeq = 0;
const key = () => `rev-${ids.next()}-${++keySeq}`;
const idem = (k = key()) => ({ key: k, requestHash: `h-${k}` });

type Role = 'ACCOUNTANT' | 'PROPERTY_MANAGER' | 'TENANT_ADMIN' | 'FRONT_DESK' | 'AUDITOR';
interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly unit: string;
  readonly svc: PaymentService;
  readonly staff: (role: Role) => Actor;
  readonly accountant: Actor;
  readonly pm: Actor;
}

async function fixture(opts: { credit?: boolean } = {}): Promise<Fixture> {
  const w = makeWorld(db, IST_DAY);
  const property = w.property();
  value(await w.create(property));
  const unit = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant', code: 'R-101' });
  const staff = (role: Role) => w.actor(role, role === 'TENANT_ADMIN' ? null : property);
  const f: Fixture = {
    w,
    property,
    unit,
    svc: new PaymentService(w.deps, vault, noFacts),
    staff,
    accountant: staff('ACCOUNTANT'),
    pm: staff('PROPERTY_MANAGER'),
  };
  if (opts.credit !== undefined) {
    const settings = new PaymentSettingsService(w.deps);
    const current = value(await settings.get(w.admin, property, w.meta));
    value(await settings.update(w.admin, property, { creditOnReceipt: opts.credit }, current.version, w.meta));
  }
  return f;
}

async function invoice(f: Fixture, line: Partial<typeof LINE> = {}) {
  const k = key();
  return value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      { target: { unitId: f.unit }, lines: [{ ...LINE, ...line }] },
      { key: k, requestHash: `h-${k}` },
      f.w.meta,
    ),
  ).body;
}

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}
const accountOf = async (f: Fixture) =>
  (
    await rows<{ id: string }>(`SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`, [
      f.property,
      f.unit,
    ])
  )[0]!.id;

const offline = (account: string, over: Partial<RecordOfflinePaymentInput> = {}): RecordOfflinePaymentInput => ({
  accountId: account,
  mode: 'cash',
  amountMinor: 118_000n,
  paymentDate: TODAY,
  reference: null,
  bankName: null,
  allocations: null,
  ...over,
});
const record = (f: Fixture, i: RecordOfflinePaymentInput) =>
  f.svc.recordOffline(f.accountant, f.property, i, idem(), f.w.meta);
const request = (f: Fixture, paymentId: string, by: Actor = f.accountant, k?: string, reason = 'Entered twice') =>
  f.svc.requestReversal(by, f.property, paymentId, { reason }, idem(k), f.w.meta);
const pendingOf = (body: { reversalRequests: readonly { id: string; state: string; version: number }[] }) =>
  body.reversalRequests.find((r) => r.state === 'pending')!;
const approve = (f: Fixture, paymentId: string, requestId: string, version: number, by: Actor = f.pm, k?: string) =>
  f.svc.approveReversal(by, f.property, paymentId, requestId, { version }, idem(k), f.w.meta);
const reject = (f: Fixture, paymentId: string, requestId: string, version: number, by: Actor = f.pm) =>
  f.svc.rejectReversal(by, f.property, paymentId, requestId, { version, reason: 'Not a duplicate' }, f.w.meta);

/** Request then approve; the approved answer. */
async function reverse(f: Fixture, paymentId: string) {
  const r = value(await request(f, paymentId));
  const q = pendingOf(r.body);
  return value(await approve(f, paymentId, q.id, q.version));
}

const ledgerOf = (account: string) =>
  rows<{ entry_type: string; balance_delta: string; advance_delta: string; business_date: string; ref_id: string }>(
    `SELECT entry_type, balance_delta::text AS balance_delta, advance_delta::text AS advance_delta,
            business_date::text AS business_date, ref_id
       FROM receivables.ledger_entry WHERE account_id = $1 ORDER BY seq`,
    [account],
  );
const invoiceRow = async (id: string) =>
  (
    await rows<{ status: string; paid: string }>(
      `SELECT status, amount_paid_minor::text AS paid FROM receivables.invoice WHERE id = $1`,
      [id],
    )
  )[0]!;
const allocationRows = (paymentId: string) =>
  rows<{ invoice_id: string; amount: string; reverses: boolean; provisional: boolean }>(
    `SELECT invoice_id, amount_minor::text AS amount, reverses_id IS NOT NULL AS reverses, provisional
       FROM receivables.payment_allocation WHERE payment_id = $1 ORDER BY created_at, id`,
    [paymentId],
  );
const creditRows = (account: string) =>
  rows<{ invoice_id: string; amount: string; reverses: boolean; reason: string | null }>(
    `SELECT invoice_id, amount_minor::text AS amount, reverses_id IS NOT NULL AS reverses, reason
       FROM receivables.credit_application WHERE account_id = $1 ORDER BY created_at, id`,
    [account],
  );
const outboxOf = (aggregate: string) =>
  rows<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM receivables.outbox_event WHERE aggregate_id = $1 ORDER BY id`,
    [aggregate],
  );
const receiptOf = async (paymentId: string) =>
  (
    await rows<{ id: string; number: string; state: string; sequence_no: number; cancelled: boolean }>(
      `SELECT id, number, state, sequence_no, cancelled_at IS NOT NULL AS cancelled FROM receivables.receipt
        WHERE payment_id = $1`,
      [paymentId],
    )
  )[0]!;
const sqlError = async (p: Promise<unknown>): Promise<{ code?: string; constraint?: string; message?: string }> => {
  try {
    await p;
    return {};
  } catch (e) {
    return e as { code?: string; constraint?: string; message?: string };
  }
};

async function findings(f: Fixture) {
  const rec = new InvoiceReconciliation({
    uow: f.w.deps.uow,
    ids,
    clock: f.w.deps.clock,
    properties: f.w.deps.properties,
    alerts: { alert: () => undefined },
  });
  await rec.checkProperty(f.w.tenant, f.property, ids.next());
  return rows<{ kind: string }>(`SELECT kind FROM receivables.reconciliation_finding WHERE property_id = $1`, [
    f.property,
  ]);
}

/** BR-MNY-04: every account's caches equal the ledger recomputation; no running balance is negative; no finding. */
async function expectBooks(f: Fixture, label: string) {
  const accounts = await rows<{ id: string; balance: string; advance: string }>(
    `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
      WHERE property_id = $1`,
    [f.property],
  );
  for (const a of accounts) {
    const [l] = await rows<{ b: string; a: string; neg: string }>(
      `SELECT COALESCE(sum(balance_delta), 0)::text AS b, COALESCE(sum(advance_delta), 0)::text AS a,
              count(*) FILTER (WHERE balance_after < 0 OR advance_after < 0)::text AS neg
         FROM receivables.ledger_entry WHERE account_id = $1`,
      [a.id],
    );
    expect(l!.b, `${label}: balance`).toBe(a.balance);
    expect(l!.a, `${label}: advance`).toBe(a.advance);
    expect(l!.neg, `${label}: no negative running balance`).toBe('0');
  }
  expect(await findings(f), `${label}: reconciliation`).toEqual([]);
}

describe('PAY-07 / RCT-06 / BR-PAY-08 a reversal reverses exactly what the payment did', () => {
  it('PAY-07: cash that paid an invoice and left 32,000 advance: request, approve; exact rows, invoice posted, lot reversed, one payment_reversed row, receipt cancelled keeping its number, two events', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountOf(f);
    const paid = value(await record(f, offline(account, { amountMinor: 150_000n })));
    expect(paid.body).toMatchObject({ state: 'success', allocatedMinor: 118_000, advanceMinor: 32_000 });
    const before = await receiptOf(paid.body.id);

    const asked = value(await request(f, paid.body.id));
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({
      state: 'success',
      reversalRequests: [{ state: 'pending', reason: 'Entered twice' }],
    });
    expect(asked.body.reversalRequests[0]!.requestedBy).toBe(f.accountant.userId);
    // Nothing financial moves on a request.
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid', paid: '118000' });

    const q = pendingOf(asked.body);
    const done = value(await approve(f, paid.body.id, q.id, q.version));
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      state: 'reversed',
      allocations: [],
      allocatedMinor: 0,
      advanceMinor: 0,
      receipt: { id: before.id, number: before.number, state: 'cancelled' },
      reversalRequests: [{ id: q.id, state: 'approved', decidedBy: f.pm.userId }],
    });
    expect(await invoiceRow(inv.id)).toEqual({ status: 'posted', paid: '0' });
    expect((await allocationRows(paid.body.id)).map((a) => [a.invoice_id, a.amount, a.reverses])).toEqual([
      [inv.id, '118000', false],
      [inv.id, '-118000', true],
    ]);
    const ledger = await ledgerOf(account);
    expect(
      ledger.slice(-1).map((l) => [l.entry_type, l.balance_delta, l.advance_delta, l.business_date, l.ref_id]),
    ).toEqual([['payment_reversed', '118000', '-32000', TODAY, paid.body.id]]);
    const lots = await rows<{ reversed: string }>(
      `SELECT count(*)::text AS reversed FROM receivables.advance_credit_reversal WHERE account_id = $1`,
      [account],
    );
    expect(lots[0]!.reversed).toBe('1');
    const after = await receiptOf(paid.body.id);
    expect(after).toMatchObject({
      id: before.id,
      number: before.number,
      sequence_no: before.sequence_no,
      state: 'cancelled',
      cancelled: true,
    });
    const events = await outboxOf(paid.body.id);
    const reversed = events.find((e) => e.type === 'receivables.payment.reversed.v1');
    expect(reversed?.payload).toMatchObject({
      paymentId: paid.body.id,
      accountId: account,
      requestId: q.id,
      reversedOn: TODAY,
      amountMinor: '150000',
      reversedMinor: '118000',
      advanceReversedMinor: '32000',
      invoices: [{ invoiceId: inv.id, amountMinor: '118000', state: 'posted' }],
      creditReversedMinor: '0',
      receiptId: before.id,
    });
    const cancelled = (await outboxOf(before.id)).find((e) => e.type === 'receivables.receipt.cancelled.v1');
    expect(cancelled?.payload).toMatchObject({ cause: 'payment_reversed', receiptId: before.id, cancelledOn: TODAY });
    expect(JSON.stringify(events)).not.toContain('Entered twice');
    // BR-BIL-08: with the payment reversed the invoice has no allocation left and may be cancelled.
    await expectBooks(f, 'cash reversal');
  });

  it('PAY-07 / OQ-07: a cleared cheque (credit on receipt off) is reversed; deposited is not (INVALID_STATE)', async () => {
    const f = await fixture({ credit: false });
    const inv = await invoice(f);
    const account = await accountOf(f);
    const chq = value(
      await record(
        f,
        offline(account, {
          mode: 'cheque',
          bankName: 'Synthetic Test Bank',
          chequeNumber: '000777',
          chequeDate: TODAY,
        }),
      ),
    );
    const dep = value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        chq.body.id,
        { version: chq.body.version, status: 'deposited', date: TODAY },
        idem(),
        f.w.meta,
      ),
    );
    const early = await request(f, chq.body.id);
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.error.code).toBe('INVALID_STATE');
    value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        chq.body.id,
        { version: dep.body.version, status: 'cleared', date: TODAY },
        idem(),
        f.w.meta,
      ),
    );
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid' });
    const done = await reverse(f, chq.body.id);
    expect(done.body).toMatchObject({ state: 'reversed', receipt: { state: 'cancelled' } });
    expect(await invoiceRow(inv.id)).toEqual({ status: 'posted', paid: '0' });
    expect((await ledgerOf(account)).slice(-1).map((l) => [l.entry_type, l.balance_delta, l.advance_delta])).toEqual([
      ['payment_reversed', '118000', '0'],
    ]);
    await expectBooks(f, 'cheque reversal');
  });

  it('BR-BIL-05 / OQ-126: the lot a later posting applied is reversed first (newest first), then the payment; one combined row', async () => {
    const f = await fixture();
    const one = await invoice(f);
    const account = await accountOf(f);
    const paid = value(await record(f, offline(account, { amountMinor: 168_000n }))); // 50,000 advance
    const next = await invoice(f, { taxRateBp: 0, amountMinor: 30_000 }); // BIL-12 takes 30,000 of the lot
    expect(await invoiceRow(next.id)).toEqual({ status: 'paid', paid: '30000' });
    await reverse(f, paid.body.id);
    for (const id of [one.id, next.id]) expect(await invoiceRow(id)).toEqual({ status: 'posted', paid: '0' });
    expect((await creditRows(account)).map((c) => [c.invoice_id, c.amount, c.reverses, c.reason])).toEqual([
      [next.id, '30000', false, null],
      [next.id, '-30000', true, 'Payment reversed (PAY-07, OQ-126)'],
    ]);
    // Dues: 118,000 + 30,000 come back; advance: +30,000 (credit) - 50,000 (lot) = -20,000 (what the lot still held).
    expect((await ledgerOf(account)).slice(-1).map((l) => [l.entry_type, l.balance_delta, l.advance_delta])).toEqual([
      ['payment_reversed', '148000', '-20000'],
    ]);
    const event = (await outboxOf(paid.body.id)).find((e) => e.type === 'receivables.payment.reversed.v1')!;
    expect(event.payload).toMatchObject({
      creditReversedMinor: '30000',
      creditInvoices: [{ invoiceId: next.id, amountMinor: '30000', state: 'posted' }],
    });
    await expectBooks(f, 'lot applied');
  });
});

describe('PAY-07 / OQ-07 the request and the decision', () => {
  it('PAY-07: a pending request blocks a second one (409 INVALID_STATE reversal_pending); a rejection frees the payment for a new request', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const first = value(await request(f, paid.body.id));
    const second = await request(f, paid.body.id);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('INVALID_STATE');
      expect(second.error.details).toEqual([{ reason: 'reversal_pending' }]);
    }
    const q = pendingOf(first.body);
    const rejected = value(await reject(f, paid.body.id, q.id, q.version));
    expect(rejected).toMatchObject({
      state: 'success',
      reversalRequests: [{ id: q.id, state: 'rejected', decisionReason: 'Not a duplicate', decidedBy: f.pm.userId }],
    });
    expect((await receiptOf(paid.body.id)).state).toBe('issued');
    const again = value(await request(f, paid.body.id));
    expect(again.body.reversalRequests.map((r) => r.state)).toEqual(['rejected', 'pending']);
    await expectBooks(f, 'rejected');
  });

  it('PAY-07: the requester cannot approve or reject (FORBIDDEN), even as tenant administrator; another tenant administrator may', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const admin = f.staff('TENANT_ADMIN');
    const asked = value(await request(f, paid.body.id, admin));
    const q = pendingOf(asked.body);
    for (const r of [
      await approve(f, paid.body.id, q.id, q.version, admin),
      await reject(f, paid.body.id, q.id, q.version, admin),
    ]) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    }
    const other = f.staff('TENANT_ADMIN');
    expect(value(await approve(f, paid.body.id, q.id, q.version, other)).body.state).toBe('reversed');
    await expectBooks(f, 'admin decides');
  });

  it('PAY-07: an accountant requests but cannot decide; a property manager decides but cannot request; front desk and auditor do neither (FORBIDDEN)', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    for (const who of [f.pm, f.staff('FRONT_DESK'), f.staff('AUDITOR')]) {
      const r = await request(f, paid.body.id, who);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    }
    const asked = value(await request(f, paid.body.id));
    const q = pendingOf(asked.body);
    for (const who of [f.staff('ACCOUNTANT'), f.staff('FRONT_DESK'), f.staff('AUDITOR')]) {
      const r = await approve(f, paid.body.id, q.id, q.version, who);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    }
  });

  it('OQ-07 / CLAUDE.md section 8: a stale version is VERSION_CONFLICT; a decided request is INVALID_STATE reversal_decided; a reversed payment cannot be requested again', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    const stale = await approve(f, paid.body.id, q.id, q.version + 1);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    value(await approve(f, paid.body.id, q.id, q.version));
    const twice = await approve(f, paid.body.id, q.id, q.version);
    expect(!twice.ok && twice.error.details).toEqual([{ reason: 'reversal_decided' }]);
    const late = await reject(f, paid.body.id, q.id, q.version);
    expect(!late.ok && late.error.code).toBe('INVALID_STATE');
    const again = await request(f, paid.body.id);
    expect(!again.ok && again.error.code).toBe('INVALID_STATE');
    await expectBooks(f, 'decided');
  });

  it('ADR-0011: a pending, rejected or deposited payment cannot be requested (INVALID_STATE), nothing written', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountOf(f);
    const pending = value(
      await f.svc.recordOffline(
        f.staff('FRONT_DESK'),
        f.property,
        offline(account, { amountMinor: 2_000_001n }),
        idem(),
        f.w.meta,
      ),
    );
    expect(pending.body.state).toBe('pending_confirmation');
    const r = await request(f, pending.body.id);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    const n = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.payment_approval WHERE payment_id = $1 AND kind = 'reversal'`,
      [pending.body.id],
    );
    expect(n[0]!.n).toBe('0');
  });

  it('ADR-0007: a request and an approval replay their first answer under the same key; another body under the key is IDEMPOTENCY_KEY_REUSED', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const k = key();
    const first = value(await request(f, paid.body.id, f.accountant, k));
    const replay = value(await request(f, paid.body.id, f.accountant, k));
    expect(replay.replayed).toBe(true);
    expect(replay.status).toBe(201);
    expect(replay.body.reversalRequests).toHaveLength(1);
    const reused = await f.svc.requestReversal(
      f.accountant,
      f.property,
      paid.body.id,
      { reason: 'x' },
      { key: k, requestHash: 'other' },
      f.w.meta,
    );
    expect(!reused.ok && reused.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const q = pendingOf(first.body);
    const ak = key();
    value(await approve(f, paid.body.id, q.id, q.version, f.pm, ak));
    const again = value(await approve(f, paid.body.id, q.id, q.version, f.pm, ak));
    expect([again.replayed, again.body.state]).toEqual([true, 'reversed']);
    const ledger = await ledgerOf(await accountOf(f));
    expect(ledger.filter((l) => l.entry_type === 'payment_reversed')).toHaveLength(1);
    await expectBooks(f, 'replay');
  });

  it('@isolation BR-ACC-01 / NFR-08: another property and another tenant see a 404 with a denial row; nothing written', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    const otherProperty = f.w.property();
    value(await f.w.create(otherProperty));
    const elsewhere = f.w.actor('PROPERTY_MANAGER', otherProperty);
    const r = await f.svc.approveReversal(
      elsewhere,
      otherProperty,
      paid.body.id,
      q.id,
      { version: q.version },
      idem(),
      f.w.meta,
    );
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    const g = makeWorld(db, IST_DAY);
    const foreign = g.actor('TENANT_ADMIN');
    const t = await new PaymentService(g.deps, vault, noFacts).requestReversal(
      foreign,
      f.property,
      paid.body.id,
      { reason: 'x' },
      idem(),
      g.meta,
    );
    expect(!t.ok && t.error.code).toBe('NOT_FOUND');
    const unknownRequest = await approve(f, paid.body.id, ids.next(), 1);
    expect(!unknownRequest.ok && unknownRequest.error.code).toBe('NOT_FOUND');
    const denials = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND actor_user_id = ANY($1::uuid[])`,
      [[elsewhere.userId, foreign.userId, f.pm.userId]],
    );
    // A4 (fix pass): one denial row per attempt (another property, another tenant, an unknown request).
    expect(Number(denials[0]!.n)).toBe(3);
    expect((await receiptOf(paid.body.id)).state).toBe('issued');
  });
});

describe('PAY-02 / BR-BIL-05 / E2E-05 partial payment and advance against the ledger', () => {
  it('E2E-05: 40% leaves partially_paid with the exact remainder; the rest plus 500 rupees pays it and leaves a 50,000 lot; the next posting applies it oldest first; reversing the overpayment reverses that application first', async () => {
    const f = await fixture();
    const inv = await invoice(f); // 118,000
    const account = await accountOf(f);
    const part = value(await record(f, offline(account, { amountMinor: 47_200n })));
    expect(await invoiceRow(inv.id)).toEqual({ status: 'partially_paid', paid: '47200' });
    const bal = async () =>
      (
        await rows<{ b: string; a: string }>(
          `SELECT balance_minor::text AS b, advance_balance_minor::text AS a FROM receivables.billable_account WHERE id = $1`,
          [account],
        )
      )[0]!;
    expect(await bal()).toEqual({ b: '70800', a: '0' });
    const rest = value(await record(f, offline(account, { amountMinor: 120_800n })));
    expect(rest.body).toMatchObject({ allocatedMinor: 70_800, advanceMinor: 50_000 });
    expect(await invoiceRow(inv.id)).toEqual({ status: 'paid', paid: '118000' });
    expect(await bal()).toEqual({ b: '0', a: '50000' });
    await expectBooks(f, 'after overpayment');
    const next = await invoice(f); // 118,000: the 50,000 lot is applied at posting
    expect(await invoiceRow(next.id)).toEqual({ status: 'partially_paid', paid: '50000' });
    expect(await bal()).toEqual({ b: '68000', a: '0' });
    await expectBooks(f, 'after next posting');
    await reverse(f, rest.body.id);
    expect(await invoiceRow(next.id)).toEqual({ status: 'posted', paid: '0' });
    expect(await invoiceRow(inv.id)).toEqual({ status: 'partially_paid', paid: '47200' });
    expect(await bal()).toEqual({ b: '188800', a: '0' });
    expect(part.body.state).toBe('success');
    await expectBooks(f, 'after reversal');
  });
});

describe('RCT-02 receipts stay gapless with cancelled receipts mixed in', () => {
  it('RCT-02 / RCT-06: five payments, two reversed: five consecutive numbers, the reversed two cancelled and kept', async () => {
    const f = await fixture();
    for (let i = 0; i < 5; i += 1) await invoice(f);
    const account = await accountOf(f);
    const paid = [];
    for (let i = 0; i < 5; i += 1) paid.push(value(await record(f, offline(account))));
    await reverse(f, paid[1]!.body.id);
    await reverse(f, paid[3]!.body.id);
    const receipts = await Promise.all(paid.map((p) => receiptOf(p.body.id)));
    const seq = receipts.map((r) => r.sequence_no);
    expect(seq).toEqual(Array.from({ length: 5 }, (_, i) => seq[0]! + i));
    expect(receipts.map((r) => r.state)).toEqual(['issued', 'cancelled', 'issued', 'cancelled', 'issued']);
    await expectBooks(f, 'gapless');
  });
});

describe('@concurrency PAY-07 races', () => {
  it('@concurrency PAY-07 / OQ-07: two approvals of one request at once: one reverses, the other is a 409; one ledger row', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    const [a, b] = await Promise.all([
      approve(f, paid.body.id, q.id, q.version, f.pm),
      approve(f, paid.body.id, q.id, q.version, f.staff('TENANT_ADMIN')),
    ]);
    const outcomes = [a, b].map((r) => (r.ok ? 'ok' : r.error.code)).sort();
    expect(outcomes[1]).toBe('ok');
    expect(['INVALID_STATE', 'VERSION_CONFLICT', 'CONFLICT']).toContain(outcomes[0]);
    expect((await ledgerOf(await accountOf(f))).filter((l) => l.entry_type === 'payment_reversed')).toHaveLength(1);
    await expectBooks(f, 'two approvals');
  });

  it('@concurrency PAY-05 / PAY-07: an approval racing a bounce of the same cheque: the cheque is reversed or refused, never both; the books balance', async () => {
    const f = await fixture({ credit: false });
    await invoice(f);
    const chq = value(
      await record(
        f,
        offline(await accountOf(f), {
          mode: 'cheque',
          bankName: 'Synthetic Test Bank',
          chequeNumber: '000778',
          chequeDate: TODAY,
        }),
      ),
    );
    const dep = value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        chq.body.id,
        { version: chq.body.version, status: 'deposited', date: TODAY },
        idem(),
        f.w.meta,
      ),
    );
    const clr = value(
      await f.svc.chequeStatus(
        f.accountant,
        f.property,
        chq.body.id,
        { version: dep.body.version, status: 'cleared', date: TODAY },
        idem(),
        f.w.meta,
      ),
    );
    const q = pendingOf(value(await request(f, chq.body.id)).body);
    const [approved, bounced] = await Promise.all([
      approve(f, chq.body.id, q.id, q.version),
      f.svc.chequeStatus(
        f.accountant,
        f.property,
        chq.body.id,
        { version: clr.body.version, status: 'bounced', date: TODAY, reason: 'Funds insufficient' },
        idem(),
        f.w.meta,
      ),
    ]);
    expect(approved.ok, JSON.stringify(approved)).toBe(true);
    expect(bounced.ok).toBe(false);
    if (!bounced.ok) expect(['INVALID_STATE', 'VERSION_CONFLICT', 'CONFLICT']).toContain(bounced.error.code);
    const state = await rows<{ state: string }>(`SELECT state FROM receivables.payment WHERE id = $1`, [chq.body.id]);
    expect(state[0]!.state).toBe('reversed');
    await expectBooks(f, 'approve vs bounce');
  });

  it('@concurrency BR-BIL-05 / OQ-126: an approval racing a posting that applies the same lot: one waits on the account lock; the books balance either way', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountOf(f);
    const paid = value(await record(f, offline(account, { amountMinor: 168_000n })));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    const k = key();
    const [approved, posted] = await Promise.all([
      approve(f, paid.body.id, q.id, q.version),
      f.w.svc.invoices.create(
        f.w.admin,
        f.property,
        { target: { unitId: f.unit }, lines: [{ ...LINE, taxRateBp: 0, amountMinor: 30_000 }] },
        { key: k, requestHash: `h-${k}` },
        f.w.meta,
      ),
    ]);
    expect(approved.ok, JSON.stringify(approved)).toBe(true);
    expect(posted.ok, JSON.stringify(posted)).toBe(true);
    if (posted.ok) expect(await invoiceRow(posted.value.body.id)).toEqual({ status: 'posted', paid: '0' });
    await expectBooks(f, 'approve vs posting');
  });
});

describe('0070 the database guards of a reversal request', () => {
  const asApp = async <T>(
    f: Fixture,
    work: (q: (text: string, params?: unknown[]) => Promise<unknown>) => Promise<T>,
  ) => {
    const client = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true)`, [
        f.w.tenant,
        f.property,
      ]);
      const out = await work((text, params) => client.query(text, params as unknown[]));
      await client.query('ROLLBACK');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  };
  const insertReversal = (
    f: Fixture,
    paymentId: string,
    reason: string | null,
    by: string | null = f.accountant.userId,
  ) =>
    asApp(f, (q) =>
      q(
        `INSERT INTO receivables.payment_approval (id, tenant_id, property_id, payment_id, kind, request_reason, created_by, updated_by)
         VALUES ($1, $2, $3, $4, 'reversal', $5, $6, $6)`,
        [ids.next(), f.w.tenant, f.property, paymentId, reason, by],
      ),
    );

  it('0070: a reversal row needs its reason and its requester; another kind never carries a request reason (23514)', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    expect((await sqlError(insertReversal(f, paid.body.id, null))).code).toBe('23514');
    expect((await sqlError(insertReversal(f, paid.body.id, 'Entered twice', null))).code).toBe('23514');
    const other = await sqlError(
      asApp(f, (q) =>
        q(
          `INSERT INTO receivables.payment_approval (id, tenant_id, property_id, payment_id, kind, request_reason, created_by)
           VALUES ($1, $2, $3, $4, 'backdate', 'x', $5)`,
          [ids.next(), f.w.tenant, f.property, paid.body.id, f.accountant.userId],
        ),
      ),
    );
    expect(other.code).toBe('23514');
  });

  it('0070: one pending reversal per payment (23505); a reversal of a payment that is not success or cleared is refused (23514)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountOf(f);
    const paid = value(await record(f, offline(account)));
    value(await request(f, paid.body.id));
    expect((await sqlError(insertReversal(f, paid.body.id, 'Again'))).code).toBe('23505');
    const pending = value(
      await f.svc.recordOffline(
        f.staff('FRONT_DESK'),
        f.property,
        offline(account, { amountMinor: 2_000_001n }),
        idem(),
        f.w.meta,
      ),
    );
    expect((await sqlError(insertReversal(f, pending.body.id, 'x'))).code).toBe('23514');
  });

  it('0070: a payment moves to reversed only with an approved reversal request; the requester never decides it (23514)', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const direct = await sqlError(
      asApp(f, (q) =>
        q(`UPDATE receivables.payment SET state = 'reversed', version = version + 1 WHERE id = $1`, [paid.body.id]),
      ),
    );
    expect(direct.code).toBe('23514');
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    const own = await sqlError(
      asApp(f, (run) =>
        run(
          `UPDATE receivables.payment_approval SET decision = 'approved', decided_by = $2, decided_at = now(), updated_by = $2,
                  version = version + 1
            WHERE id = $1`,
          [q.id, f.accountant.userId],
        ),
      ),
    );
    expect(own.code).toBe('23514');
  });

  it('0070: the request reason and the requester are fixed: ps_app may not update them (42501)', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    for (const set of [`request_reason = 'changed'`, `created_by = '${ids.next()}'`]) {
      const e = await sqlError(
        asApp(f, (run) => run(`UPDATE receivables.payment_approval SET ${set} WHERE id = $1`, [q.id])),
      );
      expect(e.code, set).toBe('42501');
    }
  });

  it('PAY-07: the payment detail lists reversal requests apart from the approvals of its recording', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    value(await request(f, paid.body.id));
    const read = value(await f.svc.get(f.staff('AUDITOR'), f.property, paid.body.id, f.w.meta));
    expect(read.approvals).toEqual([]);
    expect(read.reversalRequests).toHaveLength(1);
    const receipts = value(await f.svc.listReceipts(f.staff('AUDITOR'), f.property, { limit: 10 }, {}, f.w.meta));
    expect(receipts.items.map((r) => r.cancelledCause)).toEqual([null]);
  });
});

/** I5 slice 5 fix pass (OQ-155): a schedule of a collecting-entity change through the production use case. */
async function changeEntity(f: Fixture) {
  const [entity] = await rows<{ id: string; version: number }>(
    `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1 AND cancelled_at IS NULL
      ORDER BY effective_from DESC LIMIT 1`,
    [f.property],
  );
  return new CollectingEntityService(f.w.deps).create(
    f.w.admin,
    f.property,
    {
      legalName: 'Successor Synthetic Trust',
      taxRegistration: null,
      bank: BANK,
      replacesEntityId: entity!.id,
      replacesVersion: entity!.version,
      idempotency: { key: key(), requestHash: 'h' },
    },
    f.w.meta,
  );
}

describe('OQ-155 / OQ-67 / ADR-0015 a reversal approval is a money write under the full posting gate', () => {
  it('OQ-155: a waiting reversal request blocks a collecting-entity change (ENTITY_CHANGE_BLOCKED, reversal_pending, nothing written); once rejected the change is scheduled', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    const before = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.collecting_entity WHERE property_id = $1`,
      [f.property],
    );
    const blocked = await changeEntity(f);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('ENTITY_CHANGE_BLOCKED');
      expect(blocked.error.details).toEqual([{ blockers: ['reversal_pending'] }]);
    }
    expect(
      await rows<{ n: string }>(
        `SELECT count(*)::text AS n FROM receivables.collecting_entity WHERE property_id = $1`,
        [f.property],
      ),
    ).toEqual(before);
    value(await reject(f, paid.body.id, q.id, q.version));
    expect((await changeEntity(f)).ok).toBe(true);
    await expectBooks(f, 'blocked change');
  });

  it('OQ-155: with a change pending the approval is ENTITY_CHANGE_PENDING and nothing moves; a rejection is still allowed; BR-MNY-04', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountOf(f);
    const paid = value(await record(f, offline(account)));
    value(await changeEntity(f));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    const ledgerBefore = await ledgerOf(account);
    const r = await approve(f, paid.body.id, q.id, q.version);
    expect(!r.ok && r.error.code).toBe('ENTITY_CHANGE_PENDING');
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid' });
    expect(await ledgerOf(account)).toEqual(ledgerBefore);
    expect((await receiptOf(paid.body.id)).state).toBe('issued');
    const stillPending = value(await f.svc.get(f.pm, f.property, paid.body.id, f.w.meta));
    expect(stillPending.reversalRequests.map((x) => x.state)).toEqual(['pending']);
    const rejected = value(await reject(f, paid.body.id, q.id, q.version));
    expect(rejected).toMatchObject({ state: 'success', reversalRequests: [{ state: 'rejected' }] });
    await expectBooks(f, 'pending change');
  });

  it('OQ-155: once the successor is in force the approval is INVALID_STATE entity_changed and nothing moves; a rejection is still allowed; BR-MNY-04', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountOf(f);
    const paid = value(await record(f, offline(account)));
    value(await changeEntity(f));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    f.w.setTime('2026-11-24T10:00:00');
    const ledgerBefore = await ledgerOf(account);
    const r = await approve(f, paid.body.id, q.id, q.version);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('INVALID_STATE');
      expect(r.error.details).toEqual([{ reason: 'entity_changed' }]);
    }
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid' });
    expect(await ledgerOf(account)).toEqual(ledgerBefore);
    expect((await receiptOf(paid.body.id)).state).toBe('issued');
    value(await reject(f, paid.body.id, q.id, q.version));
    await expectBooks(f, 'entity changed');
  });
});

describe('architect m1 / OQ-07 a reversal request is decided only as a reversal', () => {
  it('OQ-07: the generic approval decision (decideApproval) cannot touch a reversal row; the request stays pending', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    const decided = await f.w.deps.uow.run(
      { tenantId: f.w.tenant, propertyId: f.property, userId: f.pm.userId },
      (tx) => tx.payments.decideApproval(q.id, { decision: 'approved', reason: null, decidedAt: new Date() }),
    );
    expect(decided).toBe(false);
    const [row] = await rows<{ decision: string | null; version: number }>(
      `SELECT decision, version FROM receivables.payment_approval WHERE id = $1`,
      [q.id],
    );
    expect(row).toEqual({ decision: null, version: q.version });
  });

  it('0071: a payment is not reversed under a reversal approval decided before the payment last changed (23514)', async () => {
    const f = await fixture();
    await invoice(f);
    const paid = value(await record(f, offline(await accountOf(f))));
    const q = pendingOf(value(await request(f, paid.body.id)).body);
    const client = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true)`, [
        f.w.tenant,
        f.property,
      ]);
      await client.query(
        `UPDATE receivables.payment_approval
            SET decision = 'approved', decided_by = $2, decided_at = now() - interval '1 day',
                updated_at = now() - interval '1 day', updated_by = $2, version = version + 1
          WHERE id = $1`,
        [q.id, f.pm.userId],
      );
      const stale = await sqlError(
        client.query(`UPDATE receivables.payment SET state = 'reversed', version = version + 1 WHERE id = $1`, [
          paid.body.id,
        ]),
      );
      expect(stale.code).toBe('23514');
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});

describe('architect m3 / PAY-05 a cheque reversal is a step of the cheque history', () => {
  it('PAY-05 / PAY-07: a reversed cheque has the step cleared -> reversed dated the posting day, no reason, by the approver; the cheque register shows it', async () => {
    const f = await fixture({ credit: false });
    await invoice(f);
    const account = await accountOf(f);
    const chq = value(
      await record(
        f,
        offline(account, {
          mode: 'cheque',
          bankName: 'Synthetic Test Bank',
          chequeNumber: '000778',
          chequeDate: TODAY,
        }),
      ),
    );
    let version = chq.body.version;
    for (const status of ['deposited', 'cleared'] as const)
      version = value(
        await f.svc.chequeStatus(
          f.accountant,
          f.property,
          chq.body.id,
          { version, status, date: TODAY },
          idem(),
          f.w.meta,
        ),
      ).body.version;
    await reverse(f, chq.body.id);
    const history = await rows<{
      from_state: string | null;
      to_state: string;
      status_date: string;
      reason: string | null;
      by: string;
    }>(
      `SELECT from_state, to_state, status_date::text AS status_date, reason, created_by AS by
         FROM receivables.payment_status_change WHERE payment_id = $1 ORDER BY created_at, id`,
      [chq.body.id],
    );
    expect(history.map((h) => [h.from_state, h.to_state])).toEqual([
      [null, 'received'],
      ['received', 'deposited'],
      ['deposited', 'cleared'],
      ['cleared', 'reversed'],
    ]);
    expect(history.at(-1)).toMatchObject({ status_date: TODAY, reason: null, by: f.pm.userId });
    const register = value(
      await f.svc.list(f.staff('AUDITOR'), f.property, { limit: 10 }, { mode: 'cheque' }, f.w.meta),
    );
    const listed = register.items.find((p) => p.id === chq.body.id)!;
    expect(listed.state).toBe('reversed');
    expect(listed.cheque?.history.at(-1)).toMatchObject({
      fromState: 'cleared',
      toState: 'reversed',
      statusDate: TODAY,
      reason: null,
      by: f.pm.userId,
    });
    await expectBooks(f, 'cheque history');
  });
});
