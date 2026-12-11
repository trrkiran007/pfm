import {
  ConvenienceFeeService,
  DailyCollectionsService,
  GatewayCredentialService,
  OnlinePaymentService,
  PaymentService,
  PaymentSettingsService,
  ReceiptDocumentService,
  ReceiptReprintService,
  ReceivablesNotifier,
  RECEIPT_DUPLICATE_TEMPLATE,
  SETTLEMENT_UNMATCHED,
  SettlementImportService,
  SettlementLagService,
  type GatewayMonitor,
  type ReceivablesDeps,
  type RecordOfflinePaymentInput,
  type SettlementFiles,
} from '@propsquare/application-receivables';
import { InvoiceReconciliation } from '@propsquare/application-receivables/system-entry';
import type { NotificationRequest } from '@propsquare/application-kernel';
import type { ReceiptDocument } from '@propsquare/domain-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeReceivablesObjectStore } from '../src/fake-object-store';
import { FakePaymentGateway } from '../src/fake-payment-gateway';
import { PgReceiptTokenRenderReader, ReceiptTokenVault } from '../src/receipt-tokens';
import { RazorpaySettlementReportParser } from '../src/settlement-report';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, recordingRequests, value, type TestWorld } from './support/world';

/**
 * I5 slice 9 over PostgreSQL as ps_app with RLS (PAY-09, PAY-11, RCT-07, Q-12, OQ-08, OQ-99, OQ-161, BR-MNY-01, BR-MNY-03,
 * BR-MNY-04, NFR-08, NFR-13; migrations 0080 to 0082): the convenience fee on the shared settings version, the order and the
 * capture with the fee as its own line (and nothing with the flag off), the daily fee line; the settlement import matched over
 * the real payments, idempotent on the file, append-only and alerted; the duplicate receipt copy rendered from the persisted
 * facts under its own key and the re-send delivered once. Isolation tests are named @isolation. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-27T10:00:00';
const TODAY = '2026-11-27' as LocalDate;
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };
const KEY_SECRET = 'SYNTH-KEY-SECRET-0009';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-0009';
const PDF = new Uint8Array(Buffer.from('%PDF-1.4\n% receipt\n%%EOF\n', 'latin1'));

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vault = new ReceiptTokenVault(RECEIVABLES_KEY);
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
let keySeq = 0;
const idem = () => {
  const k = `s9-${ids.next()}-${++keySeq}`;
  return { key: k, requestHash: `h-${k}` };
};
const offFlags = (off: string): Partial<ReceivablesDeps> => ({
  flags: { isEnabled: async (_t: string, flag: string) => flag !== off },
});

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}
const sqlState = async (p: Promise<unknown>): Promise<{ code?: string }> => {
  try {
    await p;
    return {};
  } catch (e) {
    return e as { code?: string };
  }
};

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly entityId: string;
  readonly unit: string;
  readonly member: string;
  readonly gateway: FakePaymentGateway;
  readonly online: OnlinePaymentService;
  readonly offline: PaymentService;
  readonly alerts: { name: string; attrs: Record<string, unknown> }[];
  readonly accountant: Actor;
}

async function fixture(w: TestWorld = makeWorld(db, IST_DAY)): Promise<Fixture> {
  const property = w.property();
  const created = value(await w.create(property)).body;
  const unit = ids.next();
  const member = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'occupied', code: 'S9-101' });
  w.parties.memberRows.push({
    tenantId: w.tenant,
    propertyId: property,
    id: member,
    name: 'Synthetic Payer',
    status: 'active',
  });
  w.parties.occupants.push({ tenantId: w.tenant, propertyId: property, unitId: unit, memberId: member });
  value(
    await new GatewayCredentialService(w.deps).put(
      w.admin,
      property,
      created.id,
      { keyId: 'rzp_test_SYNTH0009', keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET, idempotency: idem() },
      w.meta,
    ),
  );
  const gateway = new FakePaymentGateway(w.deps.gatewaySecrets);
  const alerts: Fixture['alerts'] = [];
  const sink: GatewayMonitor = { count: () => undefined, alert: (name, attrs) => void alerts.push({ name, attrs }) };
  return {
    w,
    property,
    entityId: created.id,
    unit,
    member,
    gateway,
    online: new OnlinePaymentService(w.deps, vault, noFacts, gateway, sink),
    offline: new PaymentService(w.deps, vault, noFacts),
    alerts,
    accountant: w.actor('ACCOUNTANT', property),
  };
}

async function invoice(f: Fixture) {
  return value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      { target: { unitId: f.unit }, lines: [{ ...LINE }] },
      idem(),
      f.w.meta,
    ),
  ).body;
}
const accountOf = async (f: Fixture) =>
  (
    await rows<{ id: string }>(`SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`, [
      f.property,
      f.unit,
    ])
  )[0]!.id;

async function setCardFee(f: Fixture, rule = { bearer: 'payer', fixedMinor: 0, percentBp: 200 }) {
  const fees = new ConvenienceFeeService(f.w.deps);
  const current = value(await fees.get(f.w.admin, f.property, f.w.meta));
  return value(await fees.update(f.w.admin, f.property, { card: rule }, current.version, f.w.meta));
}

/** Hosted checkout through the fake, then the signed payment.captured webhook. */
async function capture(f: Fixture, online: OnlinePaymentService, orderId: string, amountMinor?: bigint) {
  const paid = await f.gateway.checkout(orderId, amountMinor === undefined ? {} : { amountMinor });
  const d = f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
  value(
    await online.handleWebhook(
      {
        tenantId: f.w.tenant,
        credentialId: await credentialOf(f),
        rawBody: d.rawBody,
        signature: d.signature,
        eventId: d.eventId,
      },
      f.w.meta,
    ),
  );
  return paid.payment;
}
const credentialOf = async (f: Fixture) =>
  (await rows<{ id: string }>(`SELECT id FROM receivables.gateway_credential WHERE property_id = $1`, [f.property]))[0]!
    .id;

async function expectBooks(f: Fixture, label: string) {
  const accounts = await rows<{ id: string; balance: string; advance: string }>(
    `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
      WHERE property_id = $1`,
    [f.property],
  );
  for (const a of accounts) {
    const [l] = await rows<{ b: string; a: string }>(
      `SELECT COALESCE(sum(balance_delta), 0)::text AS b, COALESCE(sum(advance_delta), 0)::text AS a
         FROM receivables.ledger_entry WHERE account_id = $1`,
      [a.id],
    );
    expect(l!.b, `${label}: balance`).toBe(a.balance);
    expect(l!.a, `${label}: advance`).toBe(a.advance);
  }
  await new InvoiceReconciliation({
    uow: f.w.deps.uow,
    ids,
    clock: f.w.deps.clock,
    properties: f.w.deps.properties,
    alerts: { alert: () => undefined },
  }).checkProperty(f.w.tenant, f.property, ids.next());
  expect(
    await rows(`SELECT kind FROM receivables.reconciliation_finding WHERE property_id = $1`, [f.property]),
    `${label}: reconciliation`,
  ).toEqual([]);
}

// ---------------------------------------------------------------------------------------------------------------------------

describe('PAY-09 convenience fee over PostgreSQL (migration 0080)', () => {
  it('PAY-09 / OQ-110: the rules are stored on the billing row and share its version with the payment settings (409 on a stale one)', async () => {
    const f = await fixture();
    const fees = new ConvenienceFeeService(f.w.deps);
    const before = value(await fees.get(f.w.admin, f.property, f.w.meta));
    expect(before.rules.card).toEqual({ bearer: 'property', fixedMinor: 0, percentBp: 0 });
    const after = await setCardFee(f);
    expect(after.version).toBe(before.version + 1);
    expect(after.rules.card).toEqual({ bearer: 'payer', fixedMinor: 0, percentBp: 200 });
    const settings = new PaymentSettingsService(f.w.deps);
    const stale = await settings.update(f.w.admin, f.property, { creditOnReceipt: true }, before.version, f.w.meta);
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    expect(value(await settings.get(f.w.admin, f.property, f.w.meta)).version).toBe(after.version);
    const again = await fees.update(
      f.w.admin,
      f.property,
      { upi: { bearer: 'payer', fixedMinor: 1, percentBp: 0 } },
      before.version,
      f.w.meta,
    );
    expect(!again.ok && again.error.code).toBe('VERSION_CONFLICT');
    const [audit] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE tenant_id = $1 AND action = 'receivables.convenience_fees.updated'`,
      [f.w.tenant],
    );
    expect(audit!.n).toBe('1');
  });

  it('OQ-08 / PAY-09: an order by card carries the fee as its own line; the gateway is asked for the amount plus the fee; the capture posts the amount only', async () => {
    const f = await fixture();
    await setCardFee(f);
    const inv = await invoice(f);
    const o = value(
      await f.online.createOrder(
        f.accountant,
        f.property,
        { invoiceIds: [inv.id], amountMinor: null, method: 'card' },
        idem(),
        f.w.meta,
      ),
    ).body;
    expect(o.amountMinor).toBe(118_000);
    // The order answer keeps its pinned keys (slice 9 OQ); the staff payment detail shows the fee as its own line.
    const detail = value(await f.offline.get(f.accountant, f.property, o.paymentId, f.w.meta));
    expect(detail.gateway).toMatchObject({
      convenienceFee: { method: 'card', amountMinor: 2_360 },
      orderAmountMinor: 120_360,
    });
    expect(f.gateway.orders.get(o.checkout.orderId)?.amountMinor).toBe(120_360n);
    await capture(f, f.online, o.checkout.orderId);
    const [p] = await rows<{ state: string; amount: string; fee: string; method: string; review: string | null }>(
      `SELECT state, amount_minor::text AS amount, convenience_fee_minor::text AS fee, convenience_fee_method AS method,
              capture_review AS review FROM receivables.payment WHERE id = $1`,
      [o.paymentId],
    );
    expect(p).toEqual({ state: 'success', amount: '118000', fee: '2360', method: 'card', review: null });
    const [i] = await rows<{ status: string; paid: string }>(
      `SELECT status, amount_paid_minor::text AS paid FROM receivables.invoice WHERE id = $1`,
      [inv.id],
    );
    expect(i).toEqual({ status: 'paid', paid: '118000' });
    // The fee is never allocated and never advance: the account is settled and holds nothing.
    const [acct] = await rows<{ balance: string; advance: string }>(
      `SELECT balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account WHERE id = $1`,
      [await accountOf(f)],
    );
    expect(acct).toEqual({ balance: '0', advance: '0' });
    await expectBooks(f, 'fee capture');
  });

  it('PAY-09: when a fee is passed to the payer an order must name its method (VALIDATION_FAILED, nothing at the gateway)', async () => {
    const f = await fixture();
    await setCardFee(f);
    const inv = await invoice(f);
    const r = await f.online.createOrder(
      f.accountant,
      f.property,
      { invoiceIds: [inv.id], amountMinor: null },
      idem(),
      f.w.meta,
    );
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(f.gateway.orders.size).toBe(0);
  });

  it('Q-12 / PAY-09: with the flag off the stored rule changes nothing: the order is the open total with no fee, and the settings are FEATURE_DISABLED', async () => {
    const f = await fixture();
    await setCardFee(f);
    const offDeps = { ...f.w.deps, ...offFlags('pay.convenience_fee') };
    const off = new OnlinePaymentService(offDeps, vault, noFacts, f.gateway, {
      count: () => undefined,
      alert: () => undefined,
    });
    const inv = await invoice(f);
    const o = value(
      await off.createOrder(
        f.accountant,
        f.property,
        { invoiceIds: [inv.id], amountMinor: null, method: 'card' },
        idem(),
        f.w.meta,
      ),
    ).body;
    expect(o.amountMinor).toBe(118_000);
    expect('convenienceFee' in o).toBe(false);
    expect('orderAmountMinor' in o).toBe(false);
    expect(f.gateway.orders.get(o.checkout.orderId)?.amountMinor).toBe(118_000n);
    const [p] = await rows<{ fee: string; method: string | null }>(
      `SELECT convenience_fee_minor::text AS fee, convenience_fee_method AS method FROM receivables.payment WHERE id = $1`,
      [o.paymentId],
    );
    expect(p).toEqual({ fee: '0', method: null });
    const disabled = await new ConvenienceFeeService(offDeps).get(f.w.admin, f.property, f.w.meta);
    expect(!disabled.ok && disabled.error.code).toBe('FEATURE_DISABLED');
  });

  it('PAY-09 / API-04: the consumer quote shows each method with the server-computed fee and total', async () => {
    const f = await fixture();
    await setCardFee(f, { bearer: 'payer', fixedMinor: 500, percentBp: 100 });
    const inv = await invoice(f);
    const consumer = f.w.actor('CONSUMER', f.property);
    const facts = { consumerFacts: async () => ({ memberId: f.member, activeUnitIds: new Set([f.unit]) }) };
    const svc = new OnlinePaymentService(f.w.deps, vault, facts, f.gateway, {
      count: () => undefined,
      alert: () => undefined,
    });
    const q = value(await svc.quoteMyInvoice(consumer, f.property, inv.id, { amountMinor: null }, f.w.meta));
    expect(q).toMatchObject({ invoiceId: inv.id, amountMinor: 118_000, currency: 'INR', methodRequired: true });
    expect(q.methods).toEqual([
      { method: 'upi', bearer: 'property', convenienceFeeMinor: 0, orderAmountMinor: 118_000 },
      { method: 'card', bearer: 'payer', convenienceFeeMinor: 1_680, orderAmountMinor: 119_680 },
      { method: 'netbanking', bearer: 'property', convenienceFeeMinor: 0, orderAmountMinor: 118_000 },
      { method: 'wallet', bearer: 'property', convenienceFeeMinor: 0, orderAmountMinor: 118_000 },
    ]);
    expect(f.gateway.orders.size).toBe(0);
  });

  it('BR-MNY-03 / PAY-09: a payment’s fee never changes, and only an online payment with a method carries one (migration 0080)', async () => {
    const f = await fixture();
    await setCardFee(f);
    const inv = await invoice(f);
    const o = value(
      await f.online.createOrder(
        f.accountant,
        f.property,
        { invoiceIds: [inv.id], amountMinor: null, method: 'card' },
        idem(),
        f.w.meta,
      ),
    ).body;
    expect(
      (
        await sqlState(
          db.superPool.query(`UPDATE receivables.payment SET convenience_fee_minor = 1 WHERE id = $1`, [o.paymentId]),
        )
      ).code,
    ).toBe('23514');
    expect(
      (
        await sqlState(
          db.superPool.query(`UPDATE receivables.payment SET convenience_fee_method = 'upi' WHERE id = $1`, [
            o.paymentId,
          ]),
        )
      ).code,
    ).toBe('23514');
    const cash = value(
      await f.offline.recordOffline(
        f.accountant,
        f.property,
        {
          accountId: await accountOf(f),
          mode: 'cash',
          amountMinor: 1_000n,
          paymentDate: TODAY,
          reference: null,
          bankName: null,
          allocations: null,
        },
        idem(),
        f.w.meta,
      ),
    ).body;
    expect(
      (
        await sqlState(
          db.superPool.query(
            `UPDATE receivables.payment SET convenience_fee_minor = 10, convenience_fee_method = 'card' WHERE id = $1`,
            [cash.id],
          ),
        )
      ).code,
    ).toBe('23514');
  });

  it('PAY-10 / OQ-08: the day’s fees are their own line beside the daily summary, outside collected; a day without a fee shows zero', async () => {
    const f = await fixture();
    await setCardFee(f);
    const fees = new ConvenienceFeeService(f.w.deps);
    const daily = new DailyCollectionsService(
      f.w.deps,
      { collectorNames: async () => new Map() },
      { alert: () => undefined },
    );
    const empty = value(await fees.dayFees(f.accountant, f.property, { date: TODAY }, f.w.meta));
    expect(empty.convenienceFees).toEqual({ count: 0, amountMinor: 0 });
    const inv = await invoice(f);
    const o = value(
      await f.online.createOrder(
        f.accountant,
        f.property,
        { invoiceIds: [inv.id], amountMinor: null, method: 'card' },
        idem(),
        f.w.meta,
      ),
    ).body;
    await capture(f, f.online, o.checkout.orderId);
    const line = value(await fees.dayFees(f.accountant, f.property, { date: TODAY }, f.w.meta));
    expect(line).toEqual({
      propertyId: f.property,
      date: TODAY,
      timezone: 'Asia/Kolkata',
      currency: 'INR',
      convenienceFees: { count: 1, amountMinor: 2_360 },
    });
    const s = value(await daily.summary(f.accountant, f.property, { date: TODAY }, f.w.meta));
    expect(s.totals.collected).toEqual({ count: 1, amountMinor: 118_000 });
    // I5 slice 9 fix (owner ruling R4): the summary also carries the day's fee line while the flag is on.
    expect(s.convenienceFees).toEqual({ count: 1, amountMinor: 2_360 });
    const frontDesk = await fees.dayFees(f.w.actor('FRONT_DESK', f.property), f.property, { date: TODAY }, f.w.meta);
    expect(!frontDesk.ok && frontDesk.error.code).toBe('FORBIDDEN');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------

function settlementFiles(store: Map<string, Uint8Array>): SettlementFiles & { reads: number } {
  const files = {
    reads: 0,
    presignUpload: async (i: { key: string }) => ({
      url: `https://uploads.invalid/${i.key}`,
      fields: {},
      expiresAt: 'x',
    }),
    read: async (key: string, maxBytes: number) => {
      files.reads += 1;
      const b = store.get(key) ?? null;
      return b && b.length <= maxBytes ? b : null;
    },
  };
  return files;
}
const csv = (lines: string[]) =>
  new TextEncoder().encode(['entity_id,type,amount,fee,tax,currency', ...lines].join('\n'));

describe('PAY-11 settlement import over PostgreSQL (migration 0081)', () => {
  async function setup() {
    const f = await fixture();
    const store = new Map<string, Uint8Array>();
    const files = settlementFiles(store);
    // I5 slice 9 fix: the alert leaves through the outbox (C6); the lag is 0 here so a capture of the period is expected in it (R6).
    const svc = new SettlementImportService(f.w.deps, files, new RazorpaySettlementReportParser());
    const lag = new SettlementLagService(f.w.deps);
    value(
      await lag.update(
        f.w.admin,
        f.property,
        0,
        value(await lag.get(f.w.admin, f.property, f.w.meta)).version,
        f.w.meta,
      ),
    );
    const captured: { paymentId: string; gatewayPaymentId: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const inv = await invoice(f);
      const o = value(
        await f.online.createOrder(
          f.accountant,
          f.property,
          { invoiceIds: [inv.id], amountMinor: null },
          idem(),
          f.w.meta,
        ),
      ).body;
      const paid = await capture(f, f.online, o.checkout.orderId);
      captured.push({ paymentId: o.paymentId, gatewayPaymentId: paid.paymentId });
    }
    const upload = async (bytes: Uint8Array) => {
      const u = value(await svc.requestUpload(f.accountant, f.property, f.w.meta));
      store.set(u.key, bytes);
      return u.key;
    };
    const input = (uploadKey: string) => ({
      uploadKey,
      collectingEntityId: f.entityId,
      periodFrom: TODAY,
      periodTo: TODAY,
    });
    return { f, svc, files, captured, upload, input };
  }

  it('PAY-11: a report is matched to our captured payments: matched, amount_mismatch, unknown, missing and non_payment_entry, stored in order; flagged ones alerted; no payment changes', async () => {
    const { f, svc, captured, upload, input } = await setup();
    const [a, b] = captured;
    const file = csv([
      `${a!.gatewayPaymentId},payment,118000,2000,360,INR`,
      `${b!.gatewayPaymentId},payment,117000,2000,360,INR`,
      'pay_SYNTHNOTOURS01,payment,5000,100,18,INR',
      'rfnd_SYNTH000001,refund,5000,0,0,INR',
    ]);
    const statesBefore = await rows(
      `SELECT id, state, version FROM receivables.payment WHERE property_id = $1 ORDER BY id`,
      [f.property],
    );
    const r = value(await svc.importReport(f.accountant, f.property, input(await upload(file)), f.w.meta));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      lineCount: 4,
      flagged: 4,
      counts: {
        matched: 1,
        amount_mismatch: 1,
        unknown: 1,
        missing: 1,
        duplicate_line: 0,
        ignored: 0,
        awaiting_settlement: 0,
        non_payment_entry: 1,
      },
    });
    const lines = value(
      await svc.lines(f.accountant, f.property, r.body.id, { limit: 20, cursor: null, outcome: null }, f.w.meta),
    );
    expect(lines.items.map((l) => [l.position, l.lineNo, l.outcome, l.paymentId])).toEqual([
      [1, 2, 'matched', a!.paymentId],
      [2, 3, 'amount_mismatch', b!.paymentId],
      [3, 4, 'unknown', null],
      [4, 5, 'non_payment_entry', null],
      [5, null, 'missing', captured[2]!.paymentId],
    ]);
    expect(lines.items[1]).toMatchObject({
      reportedMinor: 117_000,
      expectedMinor: 118_000,
      feeMinor: 2_000,
      taxMinor: 360,
    });
    const flaggedOnly = value(
      await svc.lines(f.accountant, f.property, r.body.id, { limit: 20, cursor: null, outcome: 'missing' }, f.w.meta),
    );
    expect(flaggedOnly.items.map((l) => l.outcome)).toEqual(['missing']);
    // NFR-13 / C6: one alert event with ids and counts only (its consumer alerts).
    const alert = await rows<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2`,
      [r.body.id, SETTLEMENT_UNMATCHED],
    );
    expect(alert.map((x) => x.payload)).toEqual([
      {
        importId: r.body.id,
        collectingEntityId: f.entityId,
        flagged: 4,
        counts: { amountMismatch: 1, unknown: 1, missing: 1, duplicateLine: 0, nonPaymentEntry: 1 },
      },
    ]);
    // Never auto-corrected: every payment is as it was.
    expect(
      await rows(`SELECT id, state, version FROM receivables.payment WHERE property_id = $1 ORDER BY id`, [f.property]),
    ).toEqual(statesBefore);
    await expectBooks(f, 'settlement');
  });

  it('PAY-11: the same file imported again is the first import (200, one row, no second alert); another file is a new import', async () => {
    const { f, svc, captured, upload, input } = await setup();
    const file = csv(captured.map((c) => `${c.gatewayPaymentId},payment,118000,0,0,INR`));
    const first = value(await svc.importReport(f.accountant, f.property, input(await upload(file)), f.w.meta));
    const again = value(await svc.importReport(f.accountant, f.property, input(await upload(file)), f.w.meta));
    expect(first.status).toBe(201);
    expect(first.body.flagged).toBe(0);
    expect(again).toEqual({ status: 200, body: first.body });
    const [n] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.settlement_import WHERE property_id = $1`,
      [f.property],
    );
    expect(n!.n).toBe('1');
    expect(
      await rows(`SELECT 1 FROM receivables.outbox_event WHERE property_id = $1 AND type = $2`, [
        f.property,
        SETTLEMENT_UNMATCHED,
      ]),
    ).toEqual([]);
    const other = value(await svc.importReport(f.accountant, f.property, input(await upload(csv([]))), f.w.meta));
    expect(other.status).toBe(201);
    expect(other.body.counts.missing).toBe(3);
    const list = value(await svc.list(f.accountant, f.property, { limit: 1, cursor: null }, f.w.meta));
    expect(list.items.map((i) => i.id)).toEqual([other.body.id]);
    const next = value(await svc.list(f.accountant, f.property, { limit: 1, cursor: list.nextCursor }, f.w.meta));
    expect(next.items.map((i) => i.id)).toEqual([first.body.id]);
  });

  it('PAY-11: a malformed report is refused naming the line, nothing stored', async () => {
    const { f, svc, upload, input } = await setup();
    const r = await svc.importReport(
      f.accountant,
      f.property,
      input(await upload(csv(['pay_SYNTH1,payment,11.80,0,0,INR']))),
      f.w.meta,
    );
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(await rows(`SELECT 1 FROM receivables.settlement_import WHERE property_id = $1`, [f.property])).toEqual([]);
  });

  it('PAY-11 / BR-MNY-03: imports and lines are append-only for every role (migration 0081)', async () => {
    const { f, svc, upload, input } = await setup();
    const r = value(await svc.importReport(f.accountant, f.property, input(await upload(csv([]))), f.w.meta));
    expect(
      (
        await sqlState(
          db.superPool.query(`UPDATE receivables.settlement_import SET flagged = 0 WHERE id = $1`, [r.body.id]),
        )
      ).code,
    ).toBe('23514');
    expect(
      (await sqlState(db.superPool.query(`DELETE FROM receivables.settlement_line WHERE import_id = $1`, [r.body.id])))
        .code,
    ).toBe('23514');
  });

  it('@isolation NFR-08: another tenant’s or property’s import is an audited 404; ps_app reads none of it', async () => {
    const { f, svc, upload, input } = await setup();
    const r = value(await svc.importReport(f.accountant, f.property, input(await upload(csv([]))), f.w.meta));
    const other = await fixture();
    const otherSvc = new SettlementImportService(
      other.w.deps,
      settlementFiles(new Map()),
      new RazorpaySettlementReportParser(),
    );
    const g = await otherSvc.get(other.accountant, other.property, r.body.id, other.w.meta);
    expect(!g.ok && g.error.code).toBe('NOT_FOUND');
    const l = await otherSvc.lines(
      other.accountant,
      other.property,
      r.body.id,
      { limit: 5, cursor: null, outcome: null },
      other.w.meta,
    );
    expect(!l.ok && l.error.code).toBe('NOT_FOUND');
    const [d] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE tenant_id = $1 AND action = 'access.denied' AND entity_id = $2`,
      [other.w.tenant, r.body.id],
    );
    expect(d!.n).toBe('2');
    expect(
      value(await otherSvc.list(other.accountant, other.property, { limit: 5, cursor: null }, other.w.meta)).items,
    ).toEqual([]);
    // Another property of the same tenant: the key of the first property is refused, the import is a 404.
    const second = f.w.property();
    value(await f.w.create(second));
    const sameTenant = await svc.get(f.w.actor('ACCOUNTANT', second), second, r.body.id, f.w.meta);
    expect(!sameTenant.ok && sameTenant.error.code).toBe('NOT_FOUND');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------

describe('RCT-07 receipt copies over PostgreSQL (migration 0082)', () => {
  async function setup(over: Partial<ReceivablesDeps> = {}) {
    const f = await fixture(makeWorld(db, IST_DAY, over));
    const objects = new FakeReceivablesObjectStore(f.w.deps.clock);
    const rendered: ReceiptDocument[] = [];
    const renderer = new ReceiptDocumentService({
      uow: f.w.deps.uow,
      objects,
      renderer: {
        renderReceipt: async (document) => {
          rendered.push(document);
          return new Uint8Array([...PDF, rendered.length]);
        },
      },
      clock: f.w.deps.clock,
      ids,
      tokens: new PgReceiptTokenRenderReader(db.appPool, vault),
      sources: {
        property: async () => ({ name: 'Green Meadows', timezone: 'Asia/Kolkata', addressLines: ['1 Synthetic Road'] }),
        units: (t, p, u) => f.w.parties.units(t, p, u),
        members: (t, p, m) => f.w.parties.members(t, p, m),
        primaryOccupants: (t, p, u) => f.w.parties.primaryOccupants(t, p, u),
        collectorNames: async (_t, users) => new Map(users.map((u) => [u, 'Synthetic Collector'])),
      },
      webBaseUrl: 'https://app.example.test',
    });
    await invoice(f);
    const input: RecordOfflinePaymentInput = {
      accountId: await accountOf(f),
      mode: 'cash',
      amountMinor: 118_000n,
      paymentDate: TODAY,
      reference: null,
      bankName: null,
      allocations: null,
    };
    const paid = value(await f.offline.recordOffline(f.accountant, f.property, input, idem(), f.w.meta)).body;
    const receiptId = paid.receipt!.id;
    const reprints = new ReceiptReprintService(f.w.deps, objects);
    const sent: NotificationRequest[] = [];
    // I7 slice 3 (OQ-342): the notifier requests through its unit of work (the receivables outbox), recorded here.
    const notifier = new ReceivablesNotifier({ uow: recordingRequests(f.w.deps.uow, sent) });
    const renderOriginal = () =>
      renderer.renderIssued({ tenantId: f.w.tenant, propertyId: f.property, receiptId, eventId: ids.next() });
    const renderCopy = (reprintId: string, eventId = ids.next()) =>
      renderer.renderReprint({ tenantId: f.w.tenant, propertyId: f.property, reprintId, eventId });
    return { f, objects, rendered, receiptId, reprints, notifier, sent, renderOriginal, renderCopy };
  }
  const outbox = (aggregate: string, type: string) =>
    rows<{ id: string; payload: Record<string, unknown> }>(
      `SELECT id, payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2 ORDER BY occurred_at, id`,
      [aggregate, type],
    );

  it('RCT-07 / OQ-161: a re-print waits for the first render (409), then renders "Duplicate" from the persisted facts under its own key; never a new number', async () => {
    const s = await setup();
    const early = await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta);
    expect(!early.ok && early.error.code).toBe('INVALID_STATE');
    expect(!early.ok && early.error.details).toEqual([{ reason: 'pdf_not_rendered' }]);
    expect(await s.renderOriginal()).toBe('rendered');
    // The payer is renamed after issue: the copy prints the name as issued (OQ-161).
    s.f.w.parties.memberRows[0] = { ...s.f.w.parties.memberRows[0]!, name: 'Renamed Payer' };
    const copy = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    expect(copy).toMatchObject({ receiptId: s.receiptId, kind: 'print', state: 'requested', deliveryOutcome: null });
    const requested = await outbox(s.receiptId, 'receivables.receipt.reprint-requested.v1');
    expect(requested.map((e) => e.payload)).toEqual([{ reprintId: copy.id, receiptId: s.receiptId, kind: 'print' }]);
    const pending = await s.reprints.pdf(s.f.accountant, s.f.property, s.receiptId, copy.id, s.f.w.meta);
    expect(!pending.ok && pending.error.code).toBe('INVALID_STATE');
    const eventId = ids.next();
    expect(await s.renderCopy(copy.id, eventId)).toBe('rendered');
    expect(await s.renderCopy(copy.id, eventId)).toBe('duplicate');
    expect(await s.renderCopy(copy.id)).toBe('current');
    const [original, duplicate] = s.rendered;
    expect(duplicate!.duplicateMark).toBe('Duplicate');
    expect('duplicateMark' in original!).toBe(false);
    expect(duplicate!.number).toBe(original!.number);
    expect(duplicate!.payerName).toBe('Synthetic Payer');
    const [row] = await rows<{ pdf_key: string; doc_key: string }>(
      `SELECT r.pdf_key, d.pdf_key AS doc_key FROM receivables.receipt_reprint r
         JOIN receivables.receipt_document d ON d.receipt_id = r.receipt_id WHERE r.id = $1`,
      [copy.id],
    );
    expect(row!.pdf_key).toMatch(
      new RegExp(`^receivables/${s.f.w.tenant}/${s.f.property}/receipts/${s.receiptId}/[0-9a-f-]{36}\\.pdf$`),
    );
    expect(row!.pdf_key).not.toBe(row!.doc_key);
    const link = value(await s.reprints.pdf(s.f.accountant, s.f.property, s.receiptId, copy.id, s.f.w.meta));
    expect(link.url).toContain(row!.pdf_key);
    expect(await outbox(s.receiptId, 'receivables.receipt.reprint-rendered.v1')).toHaveLength(1);
    // RCT-02: no number was taken: the receipt series is where the payment left it.
    const [n] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM receivables.receipt WHERE property_id = $1`,
      [s.f.property],
    );
    expect(n!.n).toBe('1');
    const [audit] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE tenant_id = $1 AND action = 'receivables.receipt.reprinted' AND entity_id = $2`,
      [s.f.w.tenant, s.receiptId],
    );
    expect(audit!.n).toBe('1');
    const list = value(await s.reprints.list(s.f.accountant, s.f.property, s.receiptId, s.f.w.meta));
    expect(list.items.map((i) => [i.id, i.state])).toEqual([[copy.id, 'rendered']]);
  });

  it('RCT-07 / RCT-05: a re-send is delivered once to the payer on each enabled channel; a re-print sends nothing', async () => {
    const s = await setup();
    await s.renderOriginal();
    const resend = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'resend', s.f.w.meta));
    const print = value(
      await s.reprints.request(s.f.w.actor('FRONT_DESK', s.f.property), s.f.property, s.receiptId, 'print', s.f.w.meta),
    );
    await s.renderCopy(resend.id);
    await s.renderCopy(print.id);
    const rendered = await outbox(s.receiptId, 'receivables.receipt.reprint-rendered.v1');
    for (const e of rendered) {
      const payload = e.payload as { reprintId: string; receiptId: string; kind: 'print' | 'resend' };
      const input = { eventId: e.id, tenantId: s.f.w.tenant, propertyId: s.f.property, payload };
      expect(await s.notifier.handleReprintRendered(input)).toBe(payload.kind === 'resend' ? 'sent' : 'print_only');
      expect(await s.notifier.handleReprintRendered(input)).toBe('duplicate');
    }
    // A15 (ADR-0018 architect M4, OQ-342): one request with no channel replaces one send per plan channel; Communications
    // decides each channel. The request is in the receivables outbox, committed with the inbox row.
    expect(s.sent.map((n) => [n.channel ?? null, n.templateKey, n.recipient])).toEqual([
      [null, RECEIPT_DUPLICATE_TEMPLATE, { memberId: s.f.member }],
    ]);
    const requested = await rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM receivables.outbox_event WHERE type = 'receivables.notification.requested.v1'
          AND payload->>'templateKey' = $1 AND payload->'data'->>'reprintId' = $2`,
      [RECEIPT_DUPLICATE_TEMPLATE, resend.id],
    );
    expect(requested).toEqual([{ n: 1 }]);
    expect(s.sent[0]!.data).toEqual({ receiptId: s.receiptId, reprintId: resend.id });
    const outcomes = await rows<{ kind: string; delivery_outcome: string | null }>(
      `SELECT kind, delivery_outcome FROM receivables.receipt_reprint WHERE receipt_id = $1 ORDER BY kind`,
      [s.receiptId],
    );
    expect(outcomes).toEqual([
      { kind: 'print', delivery_outcome: null },
      { kind: 'resend', delivery_outcome: 'sent' },
    ]);
  });

  it('RCT-07 / BR-MNY-03: a copy’s request never changes and its render is recorded once (migration 0082)', async () => {
    const s = await setup();
    await s.renderOriginal();
    const copy = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    await s.renderCopy(copy.id);
    for (const sql of [
      `UPDATE receivables.receipt_reprint SET kind = 'resend' WHERE id = $1`,
      `UPDATE receivables.receipt_reprint SET pdf_key = pdf_key || 'x' WHERE id = $1`,
      `DELETE FROM receivables.receipt_reprint WHERE id = $1`,
    ])
      expect((await sqlState(db.superPool.query(sql, [copy.id]))).code, sql).toBe('23514');
  });

  it('Q-12: with rct.duplicate_reprint off the copies are FEATURE_DISABLED and nothing is written', async () => {
    const s = await setup(offFlags('rct.duplicate_reprint'));
    await s.renderOriginal();
    const r = await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta);
    expect(!r.ok && r.error.code).toBe('FEATURE_DISABLED');
    expect(await rows(`SELECT 1 FROM receivables.receipt_reprint WHERE receipt_id = $1`, [s.receiptId])).toEqual([]);
  });

  it('@isolation NFR-08: another tenant’s receipt is an audited 404 for a copy; a render job naming another tenant’s copy renders nothing', async () => {
    const s = await setup();
    await s.renderOriginal();
    const copy = value(await s.reprints.request(s.f.accountant, s.f.property, s.receiptId, 'print', s.f.w.meta));
    const o = await setup();
    const r = await o.reprints.request(o.f.accountant, o.f.property, s.receiptId, 'print', o.f.w.meta);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    const [d] = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE tenant_id = $1 AND action = 'access.denied' AND entity_id = $2`,
      [o.f.w.tenant, s.receiptId],
    );
    expect(d!.n).toBe('1');
    const job = await o.renderCopy(copy.id);
    expect(job).toBe('not_found');
    expect(await rows(`SELECT pdf_key FROM receivables.receipt_reprint WHERE id = $1`, [copy.id])).toEqual([
      { pdf_key: null },
    ]);
  });
});
