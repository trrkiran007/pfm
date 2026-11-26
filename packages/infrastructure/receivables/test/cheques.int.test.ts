import {
  CollectingEntityService,
  instrumentUploadKeyOf,
  PaymentService,
  PaymentSettingsService,
  type InstrumentUploadSigner,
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
 * I5 slice 3 over PostgreSQL as ps_app with RLS (PAY-04, PAY-05, BR-PAY-05, RCT-02, RCT-06, E2E-04, BR-MNY-03 to 05, OQ-05,
 * OQ-06, OQ-07, OQ-67, OQ-103, OQ-112, OQ-119; ADR-0011, ADR-0015 with addendum E): a cheque recorded, deposited, cleared or
 * bounced with credit on receipt off and on; the provisional allocations; the exact bounce reversal and its charge; the
 * migrations 0056 to 0058; the slice 2 gaps (the token-hash length check alone, a pending cheque confirmed, the entity blocker
 * for received and deposited cheques); concurrency and isolation. BR-MNY-04 after every scenario. Synthetic data only.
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
const uploads: InstrumentUploadSigner = {
  presignUpload: async (i) => ({ url: `https://uploads.invalid/${i.key}`, fields: { key: i.key }, expiresAt: 'x' }),
  // Fix pass (architect m6): a record checks the stored photo; this suite's issued keys stand for uploaded photos.
  inspectObject: async () => ({ contentType: 'image/jpeg', sizeBytes: 1_024 }),
};
let keySeq = 0;
const key = () => `chq-${ids.next()}-${++keySeq}`;
const idem = (k = key()) => ({ key: k, requestHash: `h-${k}` });

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly entityId: string;
  readonly entityVersion: number;
  readonly unit: string;
  readonly svc: PaymentService;
  readonly staff: (role: 'ACCOUNTANT' | 'FRONT_DESK' | 'PROPERTY_MANAGER' | 'TENANT_ADMIN') => Actor;
}

async function fixture(opts: { credit?: boolean } = {}) {
  const w = makeWorld(db, IST_DAY);
  const property = w.property();
  const created = value(await w.create(property)).body;
  const unit = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant', code: 'C-101' });
  const f: Fixture = {
    w,
    property,
    entityId: created.id,
    entityVersion: created.version,
    unit,
    svc: new PaymentService(w.deps, vault, noFacts, uploads),
    staff: (role) => w.actor(role, role === 'TENANT_ADMIN' ? null : property),
  };
  const settings = new PaymentSettingsService(w.deps);
  const current = value(await settings.get(w.admin, property, w.meta));
  if (opts.credit !== undefined)
    value(await settings.update(w.admin, property, { creditOnReceipt: opts.credit }, current.version, w.meta));
  return f;
}

/** OQ-103: a live charge head of the property configured as its bounce charge of `amount` paise. */
async function bounceCharge(f: Fixture, amount = 50_000n): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, allocation_priority)
     VALUES ($1, $2, $3, 'Cheque bounce charge', 0, NULL, 9)`,
    [id, f.w.tenant, f.property],
  );
  const settings = new PaymentSettingsService(f.w.deps);
  const now = value(await settings.get(f.w.admin, f.property, f.w.meta));
  value(
    await settings.update(
      f.w.admin,
      f.property,
      { bounceChargeHeadId: id, bounceChargeMinor: amount },
      now.version,
      f.w.meta,
    ),
  );
  return id;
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

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}

const accountId = async (property: string, unit: string) =>
  (
    await rows<{ id: string }>(`SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`, [
      property,
      unit,
    ])
  )[0]!.id;

const cheque = (account: string, over: Partial<RecordOfflinePaymentInput> = {}): RecordOfflinePaymentInput => ({
  accountId: account,
  mode: 'cheque',
  amountMinor: 150_000n,
  paymentDate: TODAY,
  reference: null,
  bankName: 'Synthetic Test Bank',
  allocations: null,
  chequeNumber: '000123',
  chequeDate: TODAY,
  ...over,
});

const record = (f: Fixture, i: RecordOfflinePaymentInput, actor: Actor = f.staff('ACCOUNTANT')) =>
  f.svc.recordOffline(actor, f.property, i, idem(), f.w.meta);

const status = (
  f: Fixture,
  paymentId: string,
  version: number,
  s: 'deposited' | 'cleared' | 'bounced',
  over: { reason?: string; date?: string; actor?: Actor; key?: string } = {},
) =>
  f.svc.chequeStatus(
    over.actor ?? f.staff('ACCOUNTANT'),
    f.property,
    paymentId,
    {
      version,
      status: s,
      date: over.date ?? TODAY,
      reason: s === 'bounced' ? (over.reason ?? 'Funds insufficient') : undefined,
    },
    idem(over.key),
    f.w.meta,
  );

/** BR-MNY-04 / R-01 / BR-MNY-05: caches equal the ledger, no running balance is negative, the reconciliation finds nothing. */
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
  const rec = new InvoiceReconciliation({
    uow: f.w.deps.uow,
    ids,
    clock: f.w.deps.clock,
    properties: f.w.deps.properties,
    alerts: { alert: () => undefined },
  });
  await rec.checkProperty(f.w.tenant, f.property, ids.next());
  const findings = await rows<{ kind: string; subject_kind: string }>(
    `SELECT kind, subject_kind FROM receivables.reconciliation_finding WHERE property_id = $1`,
    [f.property],
  );
  expect(findings, `${label}: reconciliation`).toEqual([]);
}

const ledgerOf = (account: string) =>
  rows<{ entry_type: string; balance_delta: string; advance_delta: string; business_date: string }>(
    `SELECT entry_type, balance_delta::text AS balance_delta, advance_delta::text AS advance_delta,
            business_date::text AS business_date
       FROM receivables.ledger_entry WHERE account_id = $1 ORDER BY seq`,
    [account],
  );
const invoiceRow = async (id: string) =>
  (
    await rows<{ status: string; paid: string; version: number }>(
      `SELECT status, amount_paid_minor::text AS paid, version FROM receivables.invoice WHERE id = $1`,
      [id],
    )
  )[0]!;
const outboxOf = (aggregate: string) =>
  rows<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM receivables.outbox_event WHERE aggregate_id = $1 ORDER BY id`,
    [aggregate],
  );
const allocationRows = (payment: string) =>
  rows<{ invoice_id: string; amount: string; provisional: boolean; reverses: boolean }>(
    `SELECT invoice_id, amount_minor::text AS amount, provisional, reverses_id IS NOT NULL AS reverses
       FROM receivables.payment_allocation WHERE payment_id = $1 ORDER BY created_at, id`,
    [payment],
  );

const sqlState = async (p: Promise<unknown>): Promise<{ code?: string; message?: string; constraint?: string }> => {
  try {
    await p;
    return {};
  } catch (e) {
    return e as { code?: string; message?: string; constraint?: string };
  }
};

describe('BR-PAY-05 / OQ-05 a cheque received with credit on receipt off', () => {
  it('BR-PAY-05: it is received with provisional allocations and a provisional receipt; nothing is paid, posted or lotted', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      mode: 'cheque',
      state: 'received',
      allocatedMinor: 118_000,
      advanceMinor: 0,
      allocations: [{ invoiceId: inv.id, amountMinor: 118_000, provisional: true }],
      receipt: { state: 'provisional' },
      cheque: {
        number: '000123',
        date: TODAY,
        creditOnReceipt: false,
        history: [{ fromState: null, toState: 'received' }],
      },
    });
    expect(r.body.receipt!.number).toMatch(/^RCT\/\d{4}\/000001$/);
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'posted', paid: '0' });
    expect((await ledgerOf(account)).map((l) => l.entry_type)).toEqual(['invoice_posted']);
    expect(await rows(`SELECT 1 FROM receivables.advance_credit WHERE ref_id = $1`, [r.body.id])).toEqual([]);
    expect((await outboxOf(r.body.id)).map((e) => e.type)).toEqual([]);
    const receiptEvents = await outboxOf(r.body.receipt!.id);
    expect(receiptEvents.map((e) => [e.type, e.payload.state])).toEqual([
      ['receivables.receipt.issued.v1', 'provisional'],
    ]);
    await expectBooks(f, 'received off');
  });

  it('OQ-05 / OQ-114: a later payment does not take what the cheque holds provisionally; it goes to the next invoice or advance', async () => {
    const f = await fixture();
    const first = await invoice(f);
    const account = await accountId(f.property, f.unit);
    value(await record(f, cheque(account, { amountMinor: 118_000n })));
    const cash = value(
      await record(f, { ...cheque(account), mode: 'cash', chequeNumber: null, chequeDate: null, amountMinor: 50_000n }),
    );
    expect(cash.body.allocations).toEqual([]);
    expect(cash.body.advanceMinor).toBe(50_000);
    expect(await invoiceRow(first.id)).toMatchObject({ status: 'posted', paid: '0' });
    await expectBooks(f, 'provisional held');
  });

  it('ADR-0011: deposited changes nothing financial; the history grows', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const before = await ledgerOf(account);
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    expect(d.body).toMatchObject({ state: 'deposited', receipt: { state: 'provisional' } });
    expect(d.body.cheque!.history.map((h) => h.toState)).toEqual(['received', 'deposited']);
    expect(await ledgerOf(account)).toEqual(before);
    await expectBooks(f, 'deposited');
  });

  it('OQ-05: cleared issues the receipt; the provisional allocation takes effect now with one allocation_cleared row dated today', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const c = value(await status(f, r.body.id, d.body.version, 'cleared'));
    expect(c.body).toMatchObject({
      state: 'cleared',
      allocatedMinor: 118_000,
      advanceMinor: 32_000,
      allocations: [{ invoiceId: inv.id, amountMinor: 118_000 }],
      receipt: { state: 'issued', number: r.body.receipt!.number },
    });
    expect(c.body.allocations[0]).not.toHaveProperty('provisional');
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid', paid: '118000' });
    const ledger = await ledgerOf(account);
    expect(ledger.map((l) => [l.entry_type, l.balance_delta, l.advance_delta, l.business_date])).toEqual([
      ['invoice_posted', '118000', '0', TODAY],
      ['allocation_cleared', '-118000', '32000', TODAY],
    ]);
    expect((await allocationRows(r.body.id)).map((a) => [a.amount, a.provisional, a.reverses])).toEqual([
      ['118000', true, false],
      ['-118000', true, true],
      ['118000', false, false],
    ]);
    expect((await outboxOf(r.body.id)).map((e) => e.type)).toEqual(['receivables.payment.succeeded.v1']);
    expect((await outboxOf(r.body.receipt!.id)).map((e) => e.payload.state)).toEqual(['provisional', 'issued']);
    await expectBooks(f, 'cleared off');
  });

  it('PAY-05 / RCT-06: bounced reverses the provisional allocation only; invoices stay; the receipt is cancelled keeping its number', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const b = value(await status(f, r.body.id, d.body.version, 'bounced'));
    expect(b.body).toMatchObject({
      state: 'bounced',
      allocations: [],
      allocatedMinor: 0,
      advanceMinor: 0,
      receipt: { state: 'cancelled', number: r.body.receipt!.number },
    });
    expect(b.body.cheque!.history.at(-1)).toMatchObject({
      toState: 'bounced',
      reason: 'Funds insufficient',
      bounceChargeOutcome: 'none',
      bounceChargeInvoiceId: null,
    });
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'posted', paid: '0' });
    expect((await ledgerOf(account)).map((l) => l.entry_type)).toEqual(['invoice_posted']);
    expect((await outboxOf(r.body.id)).map((e) => e.type)).toEqual(['receivables.cheque.bounced.v1']);
    expect((await outboxOf(r.body.id))[0]!.payload).toMatchObject({ moneyReversed: false, reversedMinor: '118000' });
    expect((await outboxOf(r.body.receipt!.id)).map((e) => e.type)).toEqual([
      'receivables.receipt.issued.v1',
      'receivables.receipt.cancelled.v1',
    ]);
    // BR-BIL-08: with the provisional allocation reversed the invoice can be cancelled again.
    const k = key();
    const cancel = await f.w.svc.invoices.cancel(
      f.w.admin,
      f.property,
      inv.id,
      { reason: 'Billed in error', version: (await invoiceRow(inv.id)).version },
      { key: k, requestHash: `h-${k}` },
      f.w.meta,
    );
    expect(cancel.ok, JSON.stringify(cancel)).toBe(true);
    await expectBooks(f, 'bounced off');
  });
});

describe('E2E-04 / OQ-05 a cheque with credit on receipt on', () => {
  it('BR-PAY-05: received takes effect at once: invoices paid, one payment_received row, the lot; the receipt is still provisional', async () => {
    const f = await fixture({ credit: true });
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    expect(r.body).toMatchObject({
      state: 'received',
      advanceMinor: 32_000,
      allocations: [{ invoiceId: inv.id }],
      receipt: { state: 'provisional' },
      cheque: { creditOnReceipt: true },
    });
    expect(r.body.allocations[0]).not.toHaveProperty('provisional');
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid', paid: '118000' });
    expect((await ledgerOf(account)).map((l) => l.entry_type)).toEqual(['invoice_posted', 'payment_received']);
    expect((await outboxOf(r.body.id)).map((e) => e.type)).toEqual(['receivables.payment.succeeded.v1']);
    await expectBooks(f, 'received on');
  });

  it('OQ-05: cleared with credit on receipt on issues the receipt and changes nothing financial', async () => {
    const f = await fixture({ credit: true });
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const before = await ledgerOf(account);
    const c = value(await status(f, r.body.id, d.body.version, 'cleared'));
    expect(c.body).toMatchObject({ state: 'cleared', receipt: { state: 'issued' }, advanceMinor: 32_000 });
    expect(await ledgerOf(account)).toEqual(before);
    expect((await outboxOf(r.body.id)).map((e) => e.type)).toEqual(['receivables.payment.succeeded.v1']);
    await expectBooks(f, 'cleared on');
  });

  it('E2E-04 / PAY-05: two invoices, the cheque bounces: allocations reversed exactly, invoices reopened, the lot reversed, one cheque_bounced row, the receipt cancelled keeping its number, the bounce charge invoiced', async () => {
    const f = await fixture({ credit: true });
    await bounceCharge(f);
    const one = await invoice(f);
    const two = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account, { amountMinor: 250_000n })));
    expect(await invoiceRow(one.id)).toMatchObject({ status: 'paid' });
    expect(await invoiceRow(two.id)).toMatchObject({ status: 'paid' });
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const b = value(await status(f, r.body.id, d.body.version, 'bounced', { reason: 'Signature mismatch' }));
    expect(b.body).toMatchObject({
      state: 'bounced',
      allocations: [],
      receipt: { state: 'cancelled', number: r.body.receipt!.number },
    });
    expect(await invoiceRow(one.id)).toMatchObject({ status: 'posted', paid: '0' });
    expect(await invoiceRow(two.id)).toMatchObject({ status: 'posted', paid: '0' });
    const ledger = await ledgerOf(account);
    expect(ledger.slice(2).map((l) => [l.entry_type, l.balance_delta, l.advance_delta])).toEqual([
      ['payment_received', '-236000', '14000'],
      ['cheque_bounced', '236000', '-14000'],
      ['invoice_posted', '50000', '0'],
    ]);
    const history = b.body.cheque!.history.at(-1)!;
    expect(history).toMatchObject({ bounceChargeOutcome: 'charged', reason: 'Signature mismatch' });
    const [charge] = await rows<{ source: string; total: string; status: string; account_id: string }>(
      `SELECT source, total_minor::text AS total, status, account_id FROM receivables.invoice WHERE id = $1`,
      [history.bounceChargeInvoiceId],
    );
    expect(charge).toEqual({ source: 'ad_hoc', total: '50000', status: 'posted', account_id: account });
    expect(
      await rows(
        `SELECT 1 FROM receivables.advance_credit_reversal v JOIN receivables.advance_credit l ON l.id = v.lot_id WHERE l.ref_id = $1`,
        [r.body.id],
      ),
    ).toHaveLength(1);
    const events = await outboxOf(r.body.id);
    expect(events.map((e) => e.type)).toEqual(['receivables.payment.succeeded.v1', 'receivables.cheque.bounced.v1']);
    expect(events[1]!.payload).toMatchObject({
      moneyReversed: true,
      reversedMinor: '236000',
      advanceReversedMinor: '14000',
      bounceChargeInvoiceId: history.bounceChargeInvoiceId,
    });
    expect(JSON.stringify(events)).not.toContain('Signature mismatch');
    expect(JSON.stringify(events)).not.toContain(r.body.receipt!.number);
    const audit = await rows<{ action: string; after: Record<string, unknown> }>(
      `SELECT action, after FROM audit.audit_log WHERE entity_id = $1 ORDER BY occurred_at, id`,
      [r.body.id],
    );
    expect(audit.map((a) => a.action)).toEqual([
      'receivables.payment.recorded',
      'receivables.payment.posted',
      'receivables.cheque.deposited',
      'receivables.cheque.bounced',
    ]);
    expect(JSON.stringify(audit)).not.toContain('Signature mismatch');
    await expectBooks(f, 'E2E-04 on');
  });

  it('OQ-126 (replaces the slice 3 advance_applied refusal, A3): a bounce whose overpayment lot a later invoice already used reverses that credit first and commits', async () => {
    const f = await fixture({ credit: true });
    const account = (await accountId(f.property, (await invoice(f)) && f.unit))!;
    const r = value(await record(f, cheque(account, { amountMinor: 200_000n })));
    const later = await invoice(f); // takes 82,000 of the 82,000 lot (BIL-12)
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const b = await status(f, r.body.id, d.body.version, 'bounced');
    expect(b.ok, JSON.stringify(b)).toBe(true);
    expect(await invoiceRow(later.id)).toMatchObject({ status: 'posted', paid: '0' });
    expect((await ledgerOf(account)).at(-1)).toMatchObject({
      entry_type: 'cheque_bounced',
      balance_delta: '200000',
      advance_delta: '0',
    });
    await expectBooks(f, 'advance applied');
  });

  it('slice 1 note m10 / OQ-103: a configured bounce charge head that is not live is skipped and recorded; no invoice', async () => {
    const f = await fixture({ credit: true });
    const head = await bounceCharge(f);
    // The head is archived after it was configured (slice 1 note m10): it is no longer live at bounce time.
    await db.superPool.query(`UPDATE receivables.charge_head SET deleted_at = now() WHERE id = $1`, [head]);
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const b = value(await status(f, r.body.id, d.body.version, 'bounced'));
    expect(b.body.cheque!.history.at(-1)).toMatchObject({
      bounceChargeOutcome: 'charge_head_inactive',
      bounceChargeInvoiceId: null,
    });
    expect(await rows(`SELECT 1 FROM receivables.invoice WHERE property_id = $1`, [f.property])).toHaveLength(1);
    await expectBooks(f, 'head inactive');
  });
});

describe('ADR-0011 / PAY-05 the cheque machine, versions and dates', () => {
  it('ADR-0011: received -> cleared, received -> bounced and bounced -> cleared are INVALID_STATE; nothing changes', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    for (const s of ['cleared', 'bounced'] as const) {
      const x = await status(f, r.body.id, r.body.version, s);
      expect(x.ok, s).toBe(false);
      if (!x.ok) expect(x.error.code, s).toBe('INVALID_STATE');
    }
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const b = value(await status(f, r.body.id, d.body.version, 'bounced'));
    const again = await status(f, r.body.id, b.body.version, 'cleared');
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe('INVALID_STATE');
    const cash = value(await record(f, { ...cheque(account), mode: 'cash', chequeNumber: null, chequeDate: null }));
    const notCheque = await status(f, cash.body.id, cash.body.version, 'deposited');
    expect(notCheque.ok).toBe(false);
    if (!notCheque.ok) expect(notCheque.error.code).toBe('INVALID_STATE');
  });

  it('PAY-05: a stale version is VERSION_CONFLICT; a date before the payment date or in the future is VALIDATION_FAILED', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const stale = await status(f, r.body.id, r.body.version + 1, 'deposited');
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('VERSION_CONFLICT');
    for (const date of ['2026-11-22', '2026-11-24']) {
      const x = await status(f, r.body.id, r.body.version, 'deposited', { date });
      expect(x.ok, date).toBe(false);
      if (!x.ok) expect(x.error.code, date).toBe('VALIDATION_FAILED');
    }
  });

  it('ADR-0007: a replayed key returns the first answer and changes nothing; the same key for another body is refused', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const k = key();
    // ADR-0007: a key is scoped by its actor, so the replay is by the same person.
    const accountant = f.staff('ACCOUNTANT');
    const first = value(await status(f, r.body.id, r.body.version, 'deposited', { key: k, actor: accountant }));
    const again = value(await status(f, r.body.id, r.body.version, 'deposited', { key: k, actor: accountant }));
    expect(again.replayed).toBe(true);
    expect(again.body).toEqual(first.body);
    const reused = await f.svc.chequeStatus(
      accountant,
      f.property,
      r.body.id,
      { version: first.body.version, status: 'cleared', date: TODAY },
      { key: k, requestHash: 'another' },
      f.w.meta,
    );
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('PAY-05: the payments list filters by mode and state (the cheque register)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const c = value(await record(f, cheque(account)));
    value(
      await record(f, { ...cheque(account), mode: 'upi', chequeNumber: null, chequeDate: null, reference: 'UTR-1' }),
    );
    const list = value(
      await f.svc.list(f.staff('ACCOUNTANT'), f.property, { limit: 10 }, { mode: 'cheque' }, f.w.meta),
    );
    expect(list.items.map((p) => p.id)).toEqual([c.body.id]);
    expect(list.items[0]!.cheque!.history).toHaveLength(1);
    const received = value(
      await f.svc.list(f.staff('ACCOUNTANT'), f.property, { limit: 10 }, { state: 'received' }, f.w.meta),
    );
    expect(received.items.map((p) => p.id)).toEqual([c.body.id]);
  });
});

describe('slice 2 gaps: a pending cheque, the entity blocker, the token-hash check', () => {
  it('ADR-0011 / OQ-07: a back-dated cheque waits; its confirmation goes through the cheque machine to received with its receipt', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account, { paymentDate: '2026-10-01' as LocalDate })));
    expect(r.body).toMatchObject({ state: 'pending_confirmation', receipt: null, cheque: { creditOnReceipt: null } });
    const k = key();
    const c = value(
      await f.svc.confirm(
        f.staff('PROPERTY_MANAGER'),
        f.property,
        r.body.id,
        { version: r.body.version },
        idem(k),
        f.w.meta,
      ),
    );
    expect(c.body).toMatchObject({
      state: 'received',
      receipt: { state: 'provisional' },
      allocations: [{ invoiceId: inv.id, provisional: true }],
      cheque: { creditOnReceipt: false },
    });
    expect(c.body.cheque!.history.map((h) => [h.fromState, h.toState])).toEqual([
      [null, 'pending_confirmation'],
      ['pending_confirmation', 'received'],
    ]);
    await expectBooks(f, 'pending cheque');
  });

  it('OQ-112: a pending cheque may be rejected (terminal, no number)', async () => {
    const f = await fixture();
    const account = (await accountId(f.property, (await invoice(f)) && f.unit))!;
    const r = value(await record(f, cheque(account, { paymentDate: '2026-10-01' as LocalDate })));
    const x = value(
      await f.svc.reject(
        f.staff('PROPERTY_MANAGER'),
        f.property,
        r.body.id,
        { version: r.body.version, reason: 'Not ours' },
        f.w.meta,
      ),
    );
    expect(x).toMatchObject({ state: 'rejected', receipt: null });
  });

  it('architect M3 / OQ-67: a received or deposited cheque blocks an entity change (unsettled_payment)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account, { amountMinor: 118_000n })));
    const change = () =>
      new CollectingEntityService(f.w.deps).create(
        f.w.admin,
        f.property,
        {
          legalName: 'Successor Synthetic Trust',
          taxRegistration: null,
          bank: BANK,
          replacesEntityId: f.entityId,
          replacesVersion: f.entityVersion,
          idempotency: { key: key(), requestHash: 'h' },
        },
        f.w.meta,
      );
    for (const label of ['received', 'deposited']) {
      if (label === 'deposited') value(await status(f, r.body.id, r.body.version, 'deposited'));
      const x = await change();
      expect(x.ok, label).toBe(false);
      if (!x.ok) {
        expect(x.error.code, label).toBe('ENTITY_CHANGE_BLOCKED');
        expect(JSON.stringify(x.error.details), label).toContain('unsettled_payment');
      }
    }
  });

  it('ADR-0008 (slice 2 gap): a receipt row with a valid sealed copy and a too-short token HMAC is refused by the length check alone (23514)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const insert = (hmacBytes: number) =>
      sqlState(
        db.superPool.query(
          `INSERT INTO receivables.receipt (id, tenant_id, property_id, payment_id, account_id, collecting_entity_id, number_series_id,
             sequence_no, number, financial_year, state, amount_minor, issue_date, issued_at, token_hmac, verification_hmac_key_version,
             verification_sealed, verification_seal_key_version)
           SELECT $1::uuid, r.tenant_id, r.property_id, r.payment_id, r.account_id, r.collecting_entity_id, r.number_series_id, 997,
                  'RCT/2627/000997', r.financial_year, 'issued', r.amount_minor, r.issue_date, now(), decode(repeat('ab', $2), 'hex'), 1,
                  decode(repeat('cd', 40), 'hex'), 1
             FROM receivables.receipt r WHERE r.id = $3`,
          [ids.next(), hmacBytes, r.body.receipt!.id],
        ),
      );
    const short = await insert(15);
    expect(short.code, short.message).toBe('23514');
    expect(short.constraint).toBe('receipt_token_hmac_check');
    const long = await insert(65);
    expect(long.code, long.message).toBe('23514');
    expect(long.constraint).toBe('receipt_token_hmac_check');
  });
});

describe('migrations 0056 to 0058 (PAY-04, PAY-05, OQ-119, BR-MNY-03, ADR-0004)', () => {
  it('0056: cheque fields only on a cheque; the cheque number, date and credit-on-receipt are fixed once set (23514)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const c = value(await record(f, cheque(account)));
    const cash = value(await record(f, { ...cheque(account), mode: 'cash', chequeNumber: null, chequeDate: null }));
    for (const [sql, label] of [
      [`UPDATE receivables.payment SET cheque_number = '999999' WHERE id = $1`, 'number'],
      [`UPDATE receivables.payment SET cheque_date = '2026-11-01' WHERE id = $1`, 'date'],
      [`UPDATE receivables.payment SET credit_on_receipt = true WHERE id = $1`, 'credit'],
    ] as const) {
      const x = await sqlState(db.superPool.query(sql, [c.body.id]));
      expect(x.code, label).toBe('23514');
    }
    for (const sql of [
      `UPDATE receivables.payment SET credit_on_receipt = false WHERE id = $1`,
      `UPDATE receivables.payment SET cheque_date = '2026-11-01' WHERE id = $1`,
    ]) {
      const x = await sqlState(db.superPool.query(sql, [cash.body.id]));
      expect(x.code, sql).toBe('23514');
    }
  });

  it('0057: the cheque history is append-only for every role and invisible across tenants (RLS forced)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const c = value(await record(f, cheque(account)));
    const upd = await sqlState(
      db.superPool.query(`UPDATE receivables.payment_status_change SET reason = 'x' WHERE payment_id = $1`, [
        c.body.id,
      ]),
    );
    // receivables.forbid_mutation (0030) answers insufficient_privilege for every role.
    expect(upd.code).toBe('42501');
    const del = await sqlState(
      db.superPool.query(`DELETE FROM receivables.payment_status_change WHERE payment_id = $1`, [c.body.id]),
    );
    expect(del.code).toBe('42501');
    const [rls] = await rows<{ rowsecurity: boolean; forced: boolean }>(
      `SELECT relrowsecurity AS rowsecurity, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'receivables.payment_status_change'::regclass`,
    );
    expect(rls).toEqual({ rowsecurity: true, forced: true });
    const app = await db.appPool.connect();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [ids.next()]);
      const seen = await app.query(`SELECT 1 FROM receivables.payment_status_change WHERE payment_id = $1`, [
        c.body.id,
      ]);
      expect(seen.rowCount).toBe(0);
      await app.query('ROLLBACK');
    } finally {
      app.release();
    }
  });

  it('OQ-119: an issued instrument key is accepted once; an unissued key or a second use is VALIDATION_FAILED', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const issued = value(
      await f.svc.requestInstrumentUpload(f.staff('FRONT_DESK'), f.property, 'image/jpeg', f.w.meta),
    );
    expect(issued.key).toMatch(new RegExp(`^receivables/${f.w.tenant}/${f.property}/instruments/[0-9a-f-]{36}$`));
    expect(issued.maxBytes).toBe(5 * 1024 * 1024);
    const first = value(await record(f, cheque(account, { instrumentUploadKey: issued.key })));
    expect(first.body.instrumentUploadKey).toBe(issued.key);
    for (const k of [issued.key, instrumentUploadKeyOf(f.w.tenant, f.property, ids.next())]) {
      const x = await record(f, cheque(account, { instrumentUploadKey: k }));
      expect(x.ok, k).toBe(false);
      if (!x.ok) {
        expect(x.error.code, k).toBe('VALIDATION_FAILED');
        expect(JSON.stringify(x.error.details), k).toContain('instrumentUploadKey');
      }
    }
    const audit = await rows<{ action: string }>(
      `SELECT action FROM audit.audit_log WHERE action = 'receivables.payment.instrument_upload.issued' AND property_id = $1`,
      [f.property],
    );
    expect(audit).toHaveLength(1);
  });

  it('@isolation OQ-119 / NFR-08: a key issued in one property is refused in another property of the tenant', async () => {
    const f = await fixture();
    const issued = value(
      await f.svc.requestInstrumentUpload(f.staff('ACCOUNTANT'), f.property, 'application/pdf', f.w.meta),
    );
    const other = f.w.property();
    value(await f.w.create(other));
    const unit = ids.next();
    f.w.parties.unitRows.push({ tenantId: f.w.tenant, propertyId: other, id: unit, status: 'vacant' });
    const k = key();
    value(
      await f.w.svc.invoices.create(
        f.w.admin,
        other,
        { target: { unitId: unit }, lines: [{ ...LINE }] },
        { key: k, requestHash: `h-${k}` },
        f.w.meta,
      ),
    );
    const account = await accountId(other, unit);
    const x = await f.svc.recordOffline(
      f.w.actor('ACCOUNTANT', other),
      other,
      cheque(account, { instrumentUploadKey: issued.key }),
      idem(),
      f.w.meta,
    );
    expect(x.ok).toBe(false);
    if (!x.ok) expect(x.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('@isolation BR-ACC-01 / NFR-08 the cheque status of another property or tenant', () => {
  it('@isolation BR-ACC-01: a cheque of another property is an audited 404 and does not move', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const other = f.w.property();
    value(await f.w.create(other));
    const x = await f.svc.chequeStatus(
      f.w.actor('ACCOUNTANT', other),
      other,
      r.body.id,
      { version: r.body.version, status: 'deposited', date: TODAY },
      idem(),
      f.w.meta,
    );
    expect(x.ok).toBe(false);
    if (!x.ok) expect(x.error.code).toBe('NOT_FOUND');
    const denials = await rows(
      `SELECT 1 FROM audit.audit_log WHERE action = 'access.denied' AND entity_id = $1 AND property_id = $2`,
      [r.body.id, other],
    );
    expect(denials).toHaveLength(1);
    const [p] = await rows<{ state: string }>(`SELECT state FROM receivables.payment WHERE id = $1`, [r.body.id]);
    expect(p!.state).toBe('received');
  });
});

describe('@concurrency PAY-05 / RCT-02 / BR-MNY-05 races', () => {
  it('@concurrency PAY-05: two status changes at the same version: one wins, the other is a 409 and nothing is applied twice', async () => {
    const f = await fixture({ credit: true });
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account)));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const results = await Promise.all([
      status(f, r.body.id, d.body.version, 'bounced'),
      status(f, r.body.id, d.body.version, 'cleared'),
    ]);
    const won = results.filter((x) => x.ok);
    expect(won).toHaveLength(1);
    for (const x of results.filter((y) => !y.ok))
      if (!x.ok) expect(['VERSION_CONFLICT', 'INVALID_STATE', 'CONFLICT']).toContain(x.error.code);
    const history = await rows(`SELECT 1 FROM receivables.payment_status_change WHERE payment_id = $1`, [r.body.id]);
    expect(history).toHaveLength(3);
    await expectBooks(f, 'two changes');
  });

  it('@concurrency PAY-05: a bounce racing a second payment on the same account serialises on the account; the books hold', async () => {
    const f = await fixture({ credit: true });
    await invoice(f);
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account, { amountMinor: 118_000n })));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const [bounce, cash] = await Promise.all([
      status(f, r.body.id, d.body.version, 'bounced'),
      record(f, { ...cheque(account), mode: 'cash', chequeNumber: null, chequeDate: null, amountMinor: 118_000n }),
    ]);
    expect(bounce.ok, JSON.stringify(bounce)).toBe(true);
    expect(cash.ok, JSON.stringify(cash)).toBe(true);
    await expectBooks(f, 'bounce vs payment');
  });

  it('@concurrency BR-BIL-08: a bounce racing a cancel of the invoice it settled: the cancel is refused or waits; the books hold', async () => {
    const f = await fixture({ credit: true });
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const r = value(await record(f, cheque(account, { amountMinor: 118_000n })));
    const d = value(await status(f, r.body.id, r.body.version, 'deposited'));
    const version = (await invoiceRow(inv.id)).version;
    const k = key();
    const [bounce, cancel] = await Promise.all([
      status(f, r.body.id, d.body.version, 'bounced'),
      f.w.svc.invoices.cancel(
        f.w.admin,
        f.property,
        inv.id,
        { reason: 'Billed in error', version },
        { key: k, requestHash: `h-${k}` },
        f.w.meta,
      ),
    ]);
    expect(bounce.ok, JSON.stringify(bounce)).toBe(true);
    // The cancel saw either the paid invoice (INVOICE_HAS_ALLOCATIONS) or, after the bounce, a newer version (VERSION_CONFLICT).
    expect(cancel.ok).toBe(false);
    if (!cancel.ok) expect(['INVOICE_HAS_ALLOCATIONS', 'VERSION_CONFLICT']).toContain(cancel.error.code);
    await expectBooks(f, 'bounce vs cancel');
  });

  it('@concurrency RCT-02 / BR-MNY-05: receipt numbers stay gapless and distinct with provisional and cancelled receipts mixed in', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const made = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        i % 2 === 0
          ? record(f, cheque(account, { amountMinor: 1_000n + BigInt(i), chequeNumber: `C${i}` }))
          : record(f, {
              ...cheque(account),
              mode: 'cash',
              chequeNumber: null,
              chequeDate: null,
              amountMinor: 1_000n + BigInt(i),
            }),
      ),
    );
    expect(
      made.every((m) => m.ok),
      JSON.stringify(made.filter((m) => !m.ok)),
    ).toBe(true);
    const cheques = made.map((m) => value(m).body).filter((p) => p.mode === 'cheque');
    for (const c of cheques.slice(0, 3)) {
      const d = value(await status(f, c.id, c.version, 'deposited'));
      value(await status(f, c.id, d.body.version, 'bounced'));
    }
    const receipts = await rows<{ seq: number; state: string }>(
      `SELECT sequence_no AS seq, state FROM receivables.receipt WHERE property_id = $1 ORDER BY sequence_no`,
      [f.property],
    );
    expect(receipts.map((x) => x.seq)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(new Set(receipts.map((x) => x.state))).toEqual(new Set(['provisional', 'issued', 'cancelled']));
    await expectBooks(f, 'RCT-02 mixed');
  });
});
