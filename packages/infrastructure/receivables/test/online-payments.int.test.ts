import {
  GatewayCredentialService,
  OnlinePaymentService,
  PAYMENT_PAID_MEANWHILE_TEMPLATE,
  PaymentService,
  PaymentSettingsService,
  ReceivablesNotifier,
  type GatewayMonitor,
  type InstrumentUploadSigner,
  type RecordOfflinePaymentInput,
} from '@propsquare/application-receivables';
import { InvoiceReconciliation } from '@propsquare/application-receivables/system-entry';
import type { NotificationRequest } from '@propsquare/application-kernel';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakePaymentGateway } from '../src/fake-payment-gateway';
import { TenantScanCredentialResolver } from '../src/gateway-events';
import { razorpayWebhookSignature } from '../src/razorpay-gateway';
import { ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 4 over PostgreSQL as ps_app with RLS (PAY-01 to PAY-03, PAY-08, BR-PAY-01 to BR-PAY-03, BR-PAY-09, RCT-02, BR-MNY-04,
 * BR-MNY-05, OQ-101, OQ-102, OQ-107, OQ-115, OQ-132, NFR-08, NFR-13; ADR-0015 addendum E, ADR-0016): online orders through the
 * fake gateway (Razorpay's signing scheme, synthetic secrets only), the webhook and the server verification applied once on the
 * gateway payment id, the paid-meanwhile advance and its notice, the review outcomes, migrations 0064 and 0065, concurrency and
 * isolation. BR-MNY-04 after every scenario. Synthetic data only; no real gateway is reached.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-27T10:00:00';
const TODAY = '2026-11-27' as LocalDate;
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };
const KEY_SECRET = 'SYNTH-KEY-SECRET-0001';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-0001';

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vault = new ReceiptTokenVault(RECEIVABLES_KEY);
const uploads: InstrumentUploadSigner = {
  presignUpload: async (i) => ({ url: `https://uploads.invalid/${i.key}`, fields: {}, expiresAt: 'x' }),
  inspectObject: async () => ({ contentType: 'image/jpeg', sizeBytes: 1_024 }),
};
let keySeq = 0;
const key = () => `onl-${ids.next()}-${++keySeq}`;
const idem = (k = key()) => ({ key: k, requestHash: `h-${k}` });
/** Every tenant the tests create; the resolver's tenant directory (the API suite proves the ps_system directory itself). */
const tenants: string[] = [];

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly entityId: string;
  readonly unit: string;
  readonly credentialId: string;
  readonly gateway: FakePaymentGateway;
  readonly svc: OnlinePaymentService;
  readonly offline: PaymentService;
  readonly monitor: { counts: string[]; alerts: { name: string; attrs: Record<string, string> }[] };
  readonly staff: (role: 'ACCOUNTANT' | 'FRONT_DESK' | 'PROPERTY_MANAGER' | 'TENANT_ADMIN' | 'AUDITOR') => Actor;
}

const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };

async function putCredential(w: TestWorld, property: string, entityId: string, secret = WEBHOOK_SECRET) {
  const svc = new GatewayCredentialService(w.deps);
  return value(
    await svc.put(
      w.admin,
      property,
      entityId,
      { keyId: 'rzp_test_SYNTH0001', keySecret: KEY_SECRET, webhookSecret: secret, idempotency: idem() },
      w.meta,
    ),
  ).body.credentialId as string;
}

async function fixture(opts: { partial?: boolean; minimum?: bigint | null; world?: TestWorld } = {}): Promise<Fixture> {
  const w = opts.world ?? makeWorld(db, IST_DAY);
  if (!tenants.includes(w.tenant)) tenants.push(w.tenant);
  const property = w.property();
  const created = value(await w.create(property)).body;
  const unit = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant', code: 'O-101' });
  const credentialId = await putCredential(w, property, created.id);
  const gateway = new FakePaymentGateway(w.deps.gatewaySecrets);
  const monitor = { counts: [] as string[], alerts: [] as { name: string; attrs: Record<string, string> }[] };
  const sink: GatewayMonitor = {
    count: (m) => void monitor.counts.push(m),
    alert: (name, attrs) => void monitor.alerts.push({ name, attrs: { ...attrs } }),
  };
  const resolver = new TenantScanCredentialResolver({ activeTenantIds: async () => [...tenants].sort() }, db.appPool);
  const svc = new OnlinePaymentService(w.deps, vault, noFacts, gateway, resolver, sink);
  if (opts.partial !== undefined || opts.minimum !== undefined) {
    const settings = new PaymentSettingsService(w.deps);
    const current = value(await settings.get(w.admin, property, w.meta));
    value(
      await settings.update(
        w.admin,
        property,
        {
          ...(opts.partial !== undefined ? { partialPaymentsEnabled: opts.partial } : {}),
          ...(opts.minimum !== undefined ? { partialMinimumMinor: opts.minimum } : {}),
        },
        current.version,
        w.meta,
      ),
    );
  }
  return {
    w,
    property,
    entityId: created.id,
    unit,
    credentialId,
    gateway,
    svc,
    offline: new PaymentService(w.deps, vault, noFacts, uploads),
    monitor,
    staff: (role) => w.actor(role, role === 'TENANT_ADMIN' ? null : property),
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

const order = (f: Fixture, invoiceIds: string[], amountMinor: bigint | null = null, actor = f.staff('ACCOUNTANT')) =>
  f.svc.createOrder(actor, f.property, { invoiceIds, amountMinor }, idem(), f.w.meta);

const deliver = (
  f: Fixture,
  d: { rawBody: Uint8Array; signature: string; eventId: string },
  credentialId = f.credentialId,
) => f.svc.handleWebhook({ credentialId, rawBody: d.rawBody, signature: d.signature, eventId: d.eventId }, f.w.meta);

/** Hosted checkout through the fake, then the signed payment.captured webhook for it. */
async function payAndDeliver(
  f: Fixture,
  orderId: string,
  eventType: 'payment.captured' | 'order.paid' = 'payment.captured',
) {
  const paid = await f.gateway.checkout(orderId);
  const delivery = f.gateway.webhook(eventType, paid.payment, WEBHOOK_SECRET);
  return { paid, delivery, answer: await deliver(f, delivery) };
}

const paymentRow = async (id: string) =>
  (
    await rows<{ state: string; gateway_payment_id: string | null; posted_at: Date | null; gateway_order_id: string }>(
      `SELECT state, gateway_payment_id, posted_at, gateway_order_id FROM receivables.payment WHERE id = $1`,
      [id],
    )
  )[0]!;
const receiptsOf = (payment: string) =>
  rows<{ id: string; number: string; state: string }>(
    `SELECT id, number, state FROM receivables.receipt WHERE payment_id = $1`,
    [payment],
  );
const ledgerOf = (account: string) =>
  rows<{ entry_type: string; balance_delta: string; advance_delta: string }>(
    `SELECT entry_type, balance_delta::text AS balance_delta, advance_delta::text AS advance_delta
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
const outboxOf = (aggregate: string) =>
  rows<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM receivables.outbox_event WHERE aggregate_id = $1 ORDER BY id`,
    [aggregate],
  );
const eventsOf = (credentialId: string) =>
  rows<{
    gateway_event_id: string | null;
    event_type: string | null;
    signature_valid: boolean;
    payload: Record<string, unknown> | null;
    payload_hash: string;
    outcome: string | null;
    needs_review: boolean;
    processed_at: Date | null;
  }>(
    `SELECT gateway_event_id, event_type, signature_valid, payload, payload_hash, outcome, needs_review, processed_at
       FROM receivables.gateway_event WHERE gateway_credential_id = $1 ORDER BY received_at, id`,
    [credentialId],
  );
const lotsOf = (payment: string) =>
  rows<{ original: string; origin: string }>(
    `SELECT original_minor::text AS original, origin FROM receivables.advance_credit WHERE ref_id = $1`,
    [payment],
  );

/** BR-MNY-04 / R-01 / BR-MNY-05: caches equal the ledger, no negative running balance, the reconciliation finds nothing. */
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
  const findings = await rows<{ kind: string }>(
    `SELECT kind FROM receivables.reconciliation_finding WHERE property_id = $1`,
    [f.property],
  );
  expect(findings, `${label}: reconciliation`).toEqual([]);
}

const sqlState = async (p: Promise<unknown>): Promise<{ code?: string; message?: string }> => {
  try {
    await p;
    return {};
  } catch (e) {
    return e as { code?: string; message?: string };
  }
};

describe('PAY-01 / BR-PAY-01 an online order is created at the gateway and stored initiated', () => {
  it('BR-PAY-01: the order is for the open total of the chosen invoices; the payment is initiated with its order and nothing posts', async () => {
    const f = await fixture();
    const a = await invoice(f);
    const b = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const before = await ledgerOf(account);
    const r = value(await order(f, [a.id, b.id]));
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      state: 'initiated',
      amountMinor: 236_000,
      currency: 'INR',
      accountId: account,
      invoiceIds: [a.id, b.id],
      checkout: { provider: 'razorpay', keyId: 'rzp_test_SYNTH0001' },
      receipt: null,
      allocatedMinor: 0,
      advanceMinor: 0,
    });
    const stored = f.gateway.orders.get(r.body.checkout.orderId)!;
    expect(stored).toMatchObject({ amountMinor: 236_000n, currency: 'INR', credentialId: f.credentialId });
    expect(await paymentRow(r.body.paymentId)).toMatchObject({
      state: 'initiated',
      gateway_payment_id: null,
      posted_at: null,
    });
    expect(await ledgerOf(account)).toEqual(before);
    expect(await receiptsOf(r.body.paymentId)).toEqual([]);
    // BR-PAY-09: the answer carries no secret.
    expect(JSON.stringify(r.body)).not.toContain(KEY_SECRET);
    expect(JSON.stringify(r.body)).not.toContain(WEBHOOK_SECRET);
    await expectBooks(f, 'order');
  });

  it('ADR-0007: a repeated Idempotency-Key answers the first order; nothing more is created at the gateway or stored', async () => {
    const f = await fixture();
    const a = await invoice(f);
    const k = idem();
    const accountant = f.staff('ACCOUNTANT');
    const first = value(
      await f.svc.createOrder(accountant, f.property, { invoiceIds: [a.id], amountMinor: null }, k, f.w.meta),
    );
    const again = value(
      await f.svc.createOrder(accountant, f.property, { invoiceIds: [a.id], amountMinor: null }, k, f.w.meta),
    );
    expect(again).toMatchObject({ replayed: true, body: { paymentId: first.body.paymentId } });
    expect(f.gateway.calls.filter((c) => c === 'createOrder')).toHaveLength(1);
    const reuse = await f.svc.createOrder(
      accountant,
      f.property,
      { invoiceIds: [a.id], amountMinor: null },
      { key: k.key, requestHash: 'another' },
      f.w.meta,
    );
    expect(!reuse.ok && reuse.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('OQ-08 / OQ-111: partial off refuses another amount; partial on with a minimum accepts from the minimum to the open total', async () => {
    const off = await fixture();
    const i = await invoice(off);
    const refused = await order(off, [i.id], 50_000n);
    expect(!refused.ok && refused.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [{ field: 'amountMinor' }],
    });
    expect(off.gateway.calls).toEqual([]);
    const on = await fixture({ partial: true, minimum: 20_000n });
    const j = await invoice(on);
    expect(!(await order(on, [j.id], 19_999n)).ok).toBe(true);
    expect(value(await order(on, [j.id], 20_000n)).body.amountMinor).toBe(20_000);
  });

  it('OQ-102: invoices of two accounts in one order are VALIDATION_FAILED; OQ-132: a cheque-held invoice is not open online', async () => {
    const f = await fixture();
    const a = await invoice(f);
    const otherUnit = ids.next();
    f.w.parties.unitRows.push({
      tenantId: f.w.tenant,
      propertyId: f.property,
      id: otherUnit,
      status: 'vacant',
      code: 'O-102',
    });
    const b = await invoice(f, otherUnit);
    const two = await order(f, [a.id, b.id]);
    expect(!two.ok && two.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'invoiceIds' }] });
    const account = await accountId(f.property, f.unit);
    value(
      await f.offline.recordOffline(
        f.staff('ACCOUNTANT'),
        f.property,
        {
          accountId: account,
          mode: 'cheque',
          amountMinor: 118_000n,
          paymentDate: TODAY,
          reference: null,
          bankName: 'Synthetic Test Bank',
          allocations: null,
          chequeNumber: '000777',
          chequeDate: TODAY,
        },
        idem(),
        f.w.meta,
      ),
    );
    const held = await order(f, [a.id]);
    expect(!held.ok && held.error.code).toBe('INVALID_STATE');
    expect(f.gateway.calls).toEqual([]);
  });

  it('PAY-08: an entity with no live credential is GATEWAY_NOT_CONFIGURED; an unreachable gateway is GATEWAY_UNAVAILABLE, nothing stored', async () => {
    const w = makeWorld(db, IST_DAY);
    tenants.push(w.tenant);
    const property = w.property();
    value(await w.create(property));
    const unit = ids.next();
    w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant', code: 'O-201' });
    const k = key();
    const inv = value(
      await w.svc.invoices.create(
        w.admin,
        property,
        { target: { unitId: unit }, lines: [{ ...LINE }] },
        { key: k, requestHash: k },
        w.meta,
      ),
    ).body;
    const gateway = new FakePaymentGateway(w.deps.gatewaySecrets);
    const svc = new OnlinePaymentService(
      w.deps,
      vault,
      noFacts,
      gateway,
      new TenantScanCredentialResolver({ activeTenantIds: async () => tenants }, db.appPool),
      { count: () => undefined, alert: () => undefined },
    );
    const none = await svc.createOrder(
      w.actor('ACCOUNTANT', property),
      property,
      { invoiceIds: [inv.id], amountMinor: null },
      idem(),
      w.meta,
    );
    expect(!none.ok && none.error.code).toBe('GATEWAY_NOT_CONFIGURED');
    const f = await fixture();
    const i = await invoice(f);
    f.gateway.unavailable = true;
    const down = await order(f, [i.id]);
    expect(!down.ok && down.error.code).toBe('GATEWAY_UNAVAILABLE');
    expect(await rows(`SELECT id FROM receivables.payment WHERE property_id = $1`, [f.property])).toEqual([]);
    expect(f.monitor.alerts.map((a) => a.name)).toContain('receivables_gateway_unavailable');
  });

  it('BR-ACC-01: an invoice of another property is an audited 404 and no order is created', async () => {
    const f = await fixture();
    const g = await fixture({ world: f.w });
    const foreign = await invoice(g);
    const r = await order(f, [foreign.id]);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(f.gateway.calls).toEqual([]);
    const denials = await rows<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE tenant_id = $1 AND action = 'access.denied' AND entity_id = $2`,
      [f.w.tenant, foreign.id],
    );
    expect(Number(denials[0]!.n)).toBeGreaterThanOrEqual(1);
  });
});

describe('PAY-03 / BR-PAY-02 / E2E-03 the verified webhook posts the payment once', () => {
  it('E2E-03: order -> hosted checkout (fake) -> signed webhook -> paid invoice, a numbered receipt, ledger balance zero; the duplicate changes nothing', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const o = value(await order(f, [inv.id])).body;
    const { paid, delivery, answer } = await payAndDeliver(f, o.checkout.orderId);
    expect(value(answer)).toEqual({ status: 200, outcome: 'applied' });
    expect(await paymentRow(o.paymentId)).toMatchObject({
      state: 'success',
      gateway_payment_id: paid.payment.paymentId,
    });
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid', paid: '118000' });
    const receipts = await receiptsOf(o.paymentId);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ state: 'issued' });
    expect(receipts[0]!.number).toMatch(/^RCT\/\d{4}\/000001$/);
    const [acct] = await rows<{ balance: string; advance: string }>(
      `SELECT balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account WHERE id = $1`,
      [account],
    );
    expect(acct).toEqual({ balance: '0', advance: '0' });
    const events = (await outboxOf(o.paymentId)).map((e) => e.type);
    expect(events).toEqual(['receivables.payment.succeeded.v1']);
    const succeeded = (await outboxOf(o.paymentId))[0]!.payload;
    expect(succeeded).toMatchObject({
      channel: 'online',
      mode: 'online',
      realisation: 'final',
      advanceMinor: '0',
      postedOn: TODAY,
    });
    expect((await outboxOf(receipts[0]!.id)).map((e) => e.type)).toEqual(['receivables.receipt.issued.v1']);
    const ledger = await ledgerOf(account);
    // The duplicate delivery and a fresh delivery of the same event under a new id both change nothing (BR-PAY-02).
    expect(value(await deliver(f, delivery))).toEqual({ status: 200, outcome: 'duplicate' });
    const again = f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    expect(value(await deliver(f, again))).toEqual({ status: 200, outcome: 'duplicate' });
    expect(await ledgerOf(account)).toEqual(ledger);
    expect(await receiptsOf(o.paymentId)).toHaveLength(1);
    expect(f.monitor.counts.filter((c) => c === 'receivables_online_payment_succeeded')).toHaveLength(1);
    await expectBooks(f, 'E2E-03');
  });

  it('BR-PAY-09 / ADR-0016: the stored event keeps gateway ids, amounts and statuses only; contact, email and VPA are dropped', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    await payAndDeliver(f, o.checkout.orderId, 'order.paid');
    const [e] = await eventsOf(f.credentialId);
    expect(e).toMatchObject({
      signature_valid: true,
      event_type: 'order.paid',
      outcome: 'applied',
      needs_review: false,
    });
    const text = JSON.stringify(e!.payload);
    for (const pii of [
      'payer@example.invalid',
      '+910000000000',
      'synthetic.payer@upi',
      'vpa',
      'email',
      'contact',
      'notes',
    ])
      expect(text).not.toContain(pii);
    expect(e!.payload).toMatchObject({
      event: 'order.paid',
      payment: { orderId: o.checkout.orderId, amount: 118_000, status: 'captured' },
    });
  });

  it('PAY-03 / NFR-13: a bad signature is WEBHOOK_SIGNATURE_INVALID, stores its hash only, changes nothing and is counted', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const paid = await f.gateway.checkout(o.checkout.orderId);
    const forged = f.gateway.webhook('payment.captured', paid.payment, 'NOT-THE-WEBHOOK-SECRET');
    const r = await deliver(f, forged);
    expect(!r.ok && r.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'initiated' });
    const [e] = await eventsOf(f.credentialId);
    expect(e).toMatchObject({
      signature_valid: false,
      gateway_event_id: null,
      event_type: null,
      payload: null,
      processed_at: null,
    });
    expect(e!.payload_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(f.monitor.counts).toEqual(['receivables_webhook_verification_failed']);
    // A missing signature is refused the same way.
    const unsigned = await f.svc.handleWebhook(
      { credentialId: f.credentialId, rawBody: forged.rawBody, signature: null, eventId: forged.eventId },
      f.w.meta,
    );
    expect(!unsigned.ok && unsigned.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    await expectBooks(f, 'bad signature');
  });

  it('PAY-03: a payment.failed webhook moves initiated to failed with payment.failed.v1 and the failure count; a later failure changes nothing', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const failed = await f.gateway.checkout(o.checkout.orderId, { status: 'failed' });
    const d = f.gateway.webhook('payment.failed', failed.payment, WEBHOOK_SECRET);
    expect(value(await deliver(f, d))).toEqual({ status: 200, outcome: 'failed' });
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'failed', posted_at: null });
    const out = await outboxOf(o.paymentId);
    expect(out.map((e) => e.type)).toEqual(['receivables.payment.failed.v1']);
    expect(out[0]!.payload).toEqual({
      paymentId: o.paymentId,
      accountId: o.accountId,
      collectingEntityId: f.entityId,
      channel: 'online',
      amountMinor: '118000',
      failedOn: TODAY,
    });
    expect(f.monitor.counts).toEqual(['receivables_online_payment_failed']);
    const second = await f.gateway.checkout(o.checkout.orderId, { status: 'failed' });
    expect(value(await deliver(f, f.gateway.webhook('payment.failed', second.payment, WEBHOOK_SECRET)))).toEqual({
      status: 200,
      outcome: 'duplicate',
    });
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'posted', paid: '0' });
    await expectBooks(f, 'failed');
  });

  it('OQ-107: a capture after the payment failed is never applied; it is flagged for review and alerted (OQ proposal)', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const failed = await f.gateway.checkout(o.checkout.orderId, { status: 'failed' });
    await deliver(f, f.gateway.webhook('payment.failed', failed.payment, WEBHOOK_SECRET));
    const { answer } = await payAndDeliver(f, o.checkout.orderId);
    expect(value(answer).outcome).toBe('captured_after_failure');
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'failed' });
    expect(f.monitor.alerts.map((a) => a.attrs.outcome)).toEqual(['captured_after_failure']);
    await expectBooks(f, 'captured after failure');
  });

  it('OQ-107: an unknown order is stored, answered 200, flagged for review and alerted; nothing is applied', async () => {
    const f = await fixture();
    const d = f.gateway.webhook(
      'payment.captured',
      {
        paymentId: 'pay_UNKNOWN000001',
        orderId: 'order_UNKNOWN00001',
        amountMinor: 118_000n,
        currency: 'INR',
        status: 'captured',
      },
      WEBHOOK_SECRET,
    );
    expect(value(await deliver(f, d))).toEqual({ status: 200, outcome: 'unknown_order' });
    const [e] = await eventsOf(f.credentialId);
    expect(e).toMatchObject({ outcome: 'unknown_order', needs_review: true });
    expect(f.monitor.alerts).toEqual([
      expect.objectContaining({
        name: 'receivables_gateway_event_review',
        attrs: expect.objectContaining({ outcome: 'unknown_order' }),
      }),
    ]);
  });

  it('OQ-107: an amount captured that differs from the order is never applied; flagged and alerted', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const paid = await f.gateway.checkout(o.checkout.orderId, { amountMinor: 100_000n });
    expect(value(await deliver(f, f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).outcome).toBe(
      'amount_mismatch',
    );
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'initiated' });
    await expectBooks(f, 'amount mismatch');
  });

  it('OQ-115 / OQ-107: a replaced credential keeps verifying and applying its own orders; another credential never applies them', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const replacement = await putCredential(f.w, f.property, f.entityId, 'SYNTH-WEBHOOK-SECRET-0002');
    const paid = await f.gateway.checkout(o.checkout.orderId);
    // The order's own (now replaced) credential URL, signed with its own secret: applied (OQ-115).
    const own = f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    // The same order at the new credential's URL, signed with the new secret: foreign, never applied (OQ-107).
    const foreign = f.gateway.webhook('payment.captured', paid.payment, 'SYNTH-WEBHOOK-SECRET-0002');
    expect(value(await deliver(f, foreign, replacement)).outcome).toBe('foreign_order');
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'initiated' });
    expect(value(await deliver(f, own)).outcome).toBe('applied');
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'success' });
    await expectBooks(f, 'replaced credential');
  });

  it('PAY-03: events the payment flow does not act on are stored and marked ignored', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const paid = await f.gateway.checkout(o.checkout.orderId, { status: 'authorized' });
    expect(value(await deliver(f, f.gateway.webhook('payment.authorized', paid.payment, WEBHOOK_SECRET))).outcome).toBe(
      'ignored',
    );
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'initiated' });
  });
});

describe('PAY-03 server-to-server verification', () => {
  it('PAY-03: verify fetches the payment from the gateway and posts it; the client claim alone (a bad signature) is refused', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const paid = await f.gateway.checkout(o.checkout.orderId);
    const bad = await f.svc.verify(
      f.staff('ACCOUNTANT'),
      f.property,
      o.paymentId,
      { gatewayPaymentId: paid.payment.paymentId, signature: 'f'.repeat(64) },
      idem(),
      f.w.meta,
    );
    expect(!bad.ok && bad.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'signature' }] });
    const r = value(
      await f.svc.verify(
        f.staff('ACCOUNTANT'),
        f.property,
        o.paymentId,
        { gatewayPaymentId: paid.payment.paymentId, signature: paid.signature },
        idem(),
        f.w.meta,
      ),
    );
    expect(r.body).toMatchObject({
      state: 'success',
      allocatedMinor: 118_000,
      advanceMinor: 0,
      receipt: { state: 'issued' },
    });
    // The webhook that follows changes nothing.
    expect(value(await deliver(f, f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).outcome).toBe(
      'duplicate',
    );
    expect(await receiptsOf(o.paymentId)).toHaveLength(1);
    await expectBooks(f, 'verify');
  });

  it('PAY-03: a gateway payment of another order is refused; an authorized one leaves the payment initiated', async () => {
    const f = await fixture();
    const a = await invoice(f);
    const b = await invoice(f);
    const oa = value(await order(f, [a.id])).body;
    const ob = value(await order(f, [b.id])).body;
    const paidB = await f.gateway.checkout(ob.checkout.orderId);
    const wrong = await f.svc.verify(
      f.staff('ACCOUNTANT'),
      f.property,
      oa.paymentId,
      { gatewayPaymentId: paidB.payment.paymentId },
      idem(),
      f.w.meta,
    );
    expect(!wrong.ok && wrong.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [{ field: 'gatewayPaymentId' }],
    });
    const auth = await f.gateway.checkout(oa.checkout.orderId, { status: 'authorized' });
    const pending = value(
      await f.svc.verify(
        f.staff('ACCOUNTANT'),
        f.property,
        oa.paymentId,
        { gatewayPaymentId: auth.payment.paymentId },
        idem(),
        f.w.meta,
      ),
    );
    expect(pending.body.state).toBe('initiated');
  });

  it('ADR-0011: verifying an offline payment is INVALID_STATE (409)', async () => {
    const f = await fixture();
    await invoice(f);
    const account = await accountId(f.property, f.unit);
    const cash = value(
      await f.offline.recordOffline(
        f.staff('ACCOUNTANT'),
        f.property,
        {
          accountId: account,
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
    const r = await f.svc.verify(
      f.staff('ACCOUNTANT'),
      f.property,
      cash.id,
      { gatewayPaymentId: 'pay_SYNTH00000001' },
      idem(),
      f.w.meta,
    );
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });
});

describe('BR-PAY-03 an invoice paid meanwhile: the online payment becomes advance and the payer is notified', () => {
  it('BR-PAY-03: cash pays the invoice after the order; the captured payment becomes a payment_overpayment lot; the payer is told', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const consumer = f.staff('ACCOUNTANT');
    const o = value(await order(f, [inv.id], null, consumer)).body;
    value(
      await f.offline.recordOffline(
        f.staff('FRONT_DESK'),
        f.property,
        {
          accountId: account,
          mode: 'cash',
          amountMinor: 118_000n,
          paymentDate: TODAY,
          reference: null,
          bankName: null,
          allocations: null,
        },
        idem(),
        f.w.meta,
      ),
    );
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid' });
    const { answer } = await payAndDeliver(f, o.checkout.orderId);
    expect(value(answer).outcome).toBe('applied');
    expect(await lotsOf(o.paymentId)).toEqual([{ original: '118000', origin: 'payment_overpayment' }]);
    const ledger = await ledgerOf(account);
    expect(ledger.at(-1)).toEqual({ entry_type: 'payment_received', balance_delta: '0', advance_delta: '118000' });
    const [succeeded] = await outboxOf(o.paymentId);
    expect(succeeded!.payload).toMatchObject({
      channel: 'online',
      allocatedMinor: '0',
      advanceMinor: '118000',
      allocations: [],
    });
    // The notifier (the worker's consumer) tells the user who opened the order, once.
    const sent: NotificationRequest[] = [];
    const notifier = new ReceivablesNotifier({
      uow: f.w.deps.uow,
      notifications: { send: async (r) => (sent.push(r), { outcome: 'sent' }) as never },
    });
    const [ev] = await rows<{ id: string }>(
      `SELECT id FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = 'receivables.payment.succeeded.v1'`,
      [o.paymentId],
    );
    const input = {
      eventId: ev!.id,
      tenantId: f.w.tenant,
      propertyId: f.property,
      payload: { paymentId: o.paymentId, channel: 'online' as const, advanceMinor: '118000' },
    };
    expect(await notifier.handlePaymentSucceeded(input)).toBe('sent');
    expect(await notifier.handlePaymentSucceeded(input)).toBe('duplicate');
    expect(sent).toEqual([
      expect.objectContaining({
        recipient: { userId: consumer.userId },
        templateKey: PAYMENT_PAID_MEANWHILE_TEMPLATE,
        data: { paymentId: o.paymentId, advanceMinor: '118000' },
      }),
    ]);
    await expectBooks(f, 'paid meanwhile');
  });

  it('BR-PAY-03: one of two invoices paid meanwhile: the other is paid, the first one’s share becomes advance', async () => {
    const f = await fixture();
    const a = await invoice(f);
    const b = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const o = value(await order(f, [a.id, b.id])).body;
    value(
      await f.offline.recordOffline(
        f.staff('ACCOUNTANT'),
        f.property,
        {
          accountId: account,
          mode: 'bank_transfer',
          amountMinor: 118_000n,
          paymentDate: TODAY,
          reference: 'UTR-SYNTH-0001',
          bankName: null,
          allocations: [{ invoiceId: a.id, amountMinor: 118_000n }],
        } as RecordOfflinePaymentInput,
        idem(),
        f.w.meta,
      ),
    );
    await payAndDeliver(f, o.checkout.orderId);
    expect(await invoiceRow(b.id)).toMatchObject({ status: 'paid', paid: '118000' });
    expect(await lotsOf(o.paymentId)).toEqual([{ original: '118000', origin: 'payment_overpayment' }]);
    await expectBooks(f, 'one paid meanwhile');
  });
});

describe('OQ-132 (slice 3 record) every allocation path counts provisional cheque holds; the offline path too', () => {
  it('OQ-132: a manual offline allocation onto an invoice a cheque holds is refused (400); the oldest-due one skips the held part', async () => {
    const f = await fixture();
    const a = await invoice(f);
    const account = await accountId(f.property, f.unit);
    value(
      await f.offline.recordOffline(
        f.staff('ACCOUNTANT'),
        f.property,
        {
          accountId: account,
          mode: 'cheque',
          amountMinor: 100_000n,
          paymentDate: TODAY,
          reference: null,
          bankName: 'Synthetic Test Bank',
          allocations: null,
          chequeNumber: '000888',
          chequeDate: TODAY,
        },
        idem(),
        f.w.meta,
      ),
    );
    const manual = await f.offline.recordOffline(
      f.staff('ACCOUNTANT'),
      f.property,
      {
        accountId: account,
        mode: 'upi',
        amountMinor: 50_000n,
        paymentDate: TODAY,
        reference: 'UPI-SYNTH-0001',
        bankName: null,
        allocations: [{ invoiceId: a.id, amountMinor: 50_000n }],
      },
      idem(),
      f.w.meta,
    );
    expect(!manual.ok && manual.error.code).toBe('VALIDATION_FAILED');
    const auto = value(
      await f.offline.recordOffline(
        f.staff('ACCOUNTANT'),
        f.property,
        {
          accountId: account,
          mode: 'upi',
          amountMinor: 50_000n,
          paymentDate: TODAY,
          reference: 'UPI-SYNTH-0002',
          bankName: null,
          allocations: null,
        },
        idem(),
        f.w.meta,
      ),
    ).body;
    expect(auto.allocations.map((x) => [x.invoiceId, x.amountMinor])).toEqual([[a.id, 18_000]]);
    expect(auto.advanceMinor).toBe(32_000);
    await expectBooks(f, 'held offline');
  });
});

describe('@concurrency BR-PAY-02 / RCT-02 races', () => {
  it('@concurrency BR-PAY-02: 20 parallel deliveries of one webhook give one success, one receipt and one ledger row', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const o = value(await order(f, [inv.id])).body;
    const paid = await f.gateway.checkout(o.checkout.orderId);
    const d = f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const answers = await Promise.all(Array.from({ length: 20 }, () => deliver(f, d)));
    // A delivery that lost a lock race is a retryable 409 (the gateway delivers again); none is applied twice.
    const outcomes = answers.map((a) => (a.ok ? a.value.outcome : a.error.code));
    expect(outcomes.filter((x) => x === 'applied')).toHaveLength(1);
    for (const x of outcomes) expect(['applied', 'duplicate', 'CONFLICT']).toContain(x);
    expect(await receiptsOf(o.paymentId)).toHaveLength(1);
    expect((await ledgerOf(account)).filter((l) => l.entry_type === 'payment_received')).toHaveLength(1);
    expect(await eventsOf(f.credentialId)).toHaveLength(1);
    await expectBooks(f, '20 deliveries');
  });

  it('@concurrency BR-PAY-02: a webhook racing a verification gives one payment and one receipt', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const paid = await f.gateway.checkout(o.checkout.orderId);
    const d = f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const [hook, verified] = await Promise.all([
      deliver(f, d),
      f.svc.verify(
        f.staff('ACCOUNTANT'),
        f.property,
        o.paymentId,
        { gatewayPaymentId: paid.payment.paymentId },
        idem(),
        f.w.meta,
      ),
    ]);
    expect(hook.ok || (!hook.ok && hook.error.code === 'CONFLICT')).toBe(true);
    expect(verified.ok || (!verified.ok && verified.error.code === 'CONFLICT')).toBe(true);
    if (!hook.ok) expect(value(await deliver(f, d)).outcome).toBe('duplicate');
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'success' });
    expect(await receiptsOf(o.paymentId)).toHaveLength(1);
    await expectBooks(f, 'webhook vs verify');
  });

  it('@concurrency BR-PAY-03: a webhook racing an offline payment on the same invoice: the invoice is paid once, the rest is advance', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f.property, f.unit);
    const o = value(await order(f, [inv.id])).body;
    const paid = await f.gateway.checkout(o.checkout.orderId);
    const d = f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const [hook, cash] = await Promise.all([
      deliver(f, d),
      f.offline.recordOffline(
        f.staff('ACCOUNTANT'),
        f.property,
        {
          accountId: account,
          mode: 'cash',
          amountMinor: 118_000n,
          paymentDate: TODAY,
          reference: null,
          bankName: null,
          allocations: null,
        },
        idem(),
        f.w.meta,
      ),
    ]);
    if (!hook.ok) expect(value(await deliver(f, d)).outcome).toMatch(/applied|duplicate/);
    expect(cash.ok).toBe(true);
    expect(await invoiceRow(inv.id)).toMatchObject({ status: 'paid', paid: '118000' });
    const lots = await rows<{ original: string }>(
      `SELECT original_minor::text AS original FROM receivables.advance_credit WHERE account_id = $1`,
      [account],
    );
    expect(lots.map((l) => l.original)).toEqual(['118000']);
    await expectBooks(f, 'webhook vs cash');
  });

  it('@concurrency RCT-02: receipts stay gapless with 10 online and 10 offline payments posted at once', async () => {
    const f = await fixture();
    const account = (async () => {
      await invoice(f);
      return accountId(f.property, f.unit);
    })();
    const acct = await account;
    const orders = [];
    for (let i = 0; i < 10; i++) {
      const inv = await invoice(f);
      orders.push(value(await order(f, [inv.id])).body);
    }
    const deliveries = [];
    for (const o of orders) {
      const paid = await f.gateway.checkout(o.checkout.orderId);
      deliveries.push(f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET));
    }
    const results = await Promise.all([
      ...deliveries.map((d) => deliver(f, d)),
      ...Array.from({ length: 10 }, () =>
        f.offline.recordOffline(
          f.staff('ACCOUNTANT'),
          f.property,
          {
            accountId: acct,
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
      ),
    ]);
    // A webhook that lost a lock race is delivered again, as the gateway does.
    for (let i = 0; i < deliveries.length; i++) if (!results[i]!.ok) value(await deliver(f, deliveries[i]!));
    const numbers = await rows<{ sequence_no: number }>(
      `SELECT sequence_no FROM receivables.receipt WHERE property_id = $1 ORDER BY sequence_no`,
      [f.property],
    );
    const offlineOk = results.slice(10).filter((r) => r.ok).length;
    expect(numbers.map((n) => n.sequence_no)).toEqual(Array.from({ length: 10 + offlineOk }, (_, i) => i + 1));
    await expectBooks(f, 'RCT-02 mixed');
  });
});

describe('@isolation NFR-08 the webhook of one tenant never touches another', () => {
  it('@isolation NFR-08: an order of tenant B delivered to tenant A’s credential is unknown to A and leaves B untouched', async () => {
    const a = await fixture();
    const b = await fixture();
    const inv = await invoice(b);
    const ob = value(await order(b, [inv.id])).body;
    const paid = await b.gateway.checkout(ob.checkout.orderId);
    // Signed with A's secret at A's URL (a merchant forwarding another's event): RLS keeps B's order out of A's scope.
    const d = b.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    expect(value(await deliver(a, d)).outcome).toBe('unknown_order');
    expect(await paymentRow(ob.paymentId)).toMatchObject({ state: 'initiated' });
    expect(await eventsOf(b.credentialId)).toEqual([]);
    const stored = await rows<{ tenant_id: string; property_id: string }>(
      `SELECT tenant_id, property_id FROM receivables.gateway_event WHERE gateway_credential_id = $1`,
      [a.credentialId],
    );
    expect(stored).toEqual([{ tenant_id: a.w.tenant, property_id: a.property }]);
  });

  it('@isolation NFR-08: the resolver names only the credential’s tenant, property and entity; an unknown id resolves to nothing', async () => {
    const a = await fixture();
    const resolver = new TenantScanCredentialResolver({ activeTenantIds: async () => [...tenants] }, db.appPool);
    expect(await resolver.resolve(a.credentialId)).toEqual({
      tenantId: a.w.tenant,
      propertyId: a.property,
      collectingEntityId: a.entityId,
    });
    expect(await resolver.resolve(ids.next())).toBeNull();
    expect(await resolver.resolve('not-a-uuid')).toBeNull();
  });

  it('@isolation NFR-08: ps_app cannot read another tenant’s gateway events (RLS, forced)', async () => {
    const a = await fixture();
    const inv = await invoice(a);
    const o = value(await order(a, [inv.id])).body;
    await payAndDeliver(a, o.checkout.orderId);
    const c = await db.appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [ids.next()]);
      expect((await c.query(`SELECT id FROM receivables.gateway_event`)).rows).toEqual([]);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});

describe('Migrations 0064 and 0065 (BR-MNY-03, BR-PAY-02, NFR-13)', () => {
  it('0064: an offline payment cannot carry gateway columns; an online payment needs its credential, order and invoices', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const e = await sqlState(
      db.superPool.query(`UPDATE receivables.payment SET gateway_order_id = 'order_OTHER000001' WHERE id = $1`, [
        o.paymentId,
      ]),
    );
    expect(e.code).toBe('23514');
    const success = await sqlState(
      db.superPool.query(`UPDATE receivables.payment SET state = 'success', posted_at = now() WHERE id = $1`, [
        o.paymentId,
      ]),
    );
    expect(success.code).toBe('23514');
  });

  it('0064: the gateway payment id is set once and is then fixed; ps_app may not change the order (column grant)', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    await payAndDeliver(f, o.checkout.orderId);
    const e = await sqlState(
      db.superPool.query(`UPDATE receivables.payment SET gateway_payment_id = 'pay_CHANGED000001' WHERE id = $1`, [
        o.paymentId,
      ]),
    );
    expect(e.code).toBe('23514');
    const [grant] = await rows<{ upd: boolean; pay: boolean }>(
      `SELECT has_column_privilege('ps_app', 'receivables.payment', 'gateway_order_id', 'UPDATE') AS upd,
              has_column_privilege('ps_app', 'receivables.payment', 'gateway_payment_id', 'UPDATE') AS pay`,
    );
    expect(grant).toEqual({ upd: false, pay: true });
  });

  it('0065: a processed event is fixed, an event is never deleted by any role, and ps_system holds nothing on it', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    await payAndDeliver(f, o.checkout.orderId);
    const changed = await sqlState(
      db.superPool.query(`UPDATE receivables.gateway_event SET outcome = 'ignored' WHERE gateway_credential_id = $1`, [
        f.credentialId,
      ]),
    );
    expect(changed.code).toBe('23514');
    const deleted = await sqlState(
      db.superPool.query(`DELETE FROM receivables.gateway_event WHERE gateway_credential_id = $1`, [f.credentialId]),
    );
    expect(deleted.code).toBeDefined();
    const [p] = await rows<{ sys: boolean; del: boolean }>(
      `SELECT has_table_privilege('ps_system', 'receivables.gateway_event', 'SELECT') AS sys,
              has_table_privilege('ps_app', 'receivables.gateway_event', 'DELETE') AS del`,
    );
    expect(p).toEqual({ sys: false, del: false });
  });

  it('0064 / 0065: a payment or an event naming a credential of another property is refused (23503)', async () => {
    const f = await fixture();
    const g = await fixture({ world: f.w });
    const inv = await invoice(f);
    const o = value(await order(f, [inv.id])).body;
    const [p] = await rows<Record<string, unknown>>(`SELECT * FROM receivables.payment WHERE id = $1`, [o.paymentId]);
    const e = await sqlState(
      db.superPool.query(
        `INSERT INTO receivables.payment (id, tenant_id, property_id, account_id, collecting_entity_id, channel, mode, state,
           amount_minor, payment_date, gateway_credential_id, gateway_order_id, order_invoice_ids)
         VALUES ($1, $2, $3, $4, $5, 'online', 'online', 'initiated', 1, $6, $7, 'order_FOREIGN00001', '["x"]')`,
        [ids.next(), f.w.tenant, f.property, p!.account_id, p!.collecting_entity_id, TODAY, g.credentialId],
      ),
    );
    expect(e.code).toBe('23503');
    const hash = razorpayWebhookSignature(new Uint8Array([2]), 'y');
    const ev = await sqlState(
      db.superPool.query(
        `INSERT INTO receivables.gateway_event (id, tenant_id, property_id, gateway_credential_id, signature_valid, payload_hash,
           received_at)
         VALUES ($1, $2, $3, $4, false, $5, now())`,
        [ids.next(), f.w.tenant, f.property, g.credentialId, hash],
      ),
    );
    expect(ev.code).toBe('23503');
  });

  it('0065: a delivery with a bad signature cannot carry a body, a type or an event id', async () => {
    const f = await fixture();
    const hash = razorpayWebhookSignature(new Uint8Array([1]), 'x');
    const e = await sqlState(
      db.superPool.query(
        `INSERT INTO receivables.gateway_event (id, tenant_id, property_id, gateway_credential_id, gateway_event_id, signature_valid,
           payload_hash, payload, received_at)
         VALUES ($1, $2, $3, $4, 'evt_FORGED000001', false, $5, '{"a":1}', now())`,
        [ids.next(), f.w.tenant, f.property, f.credentialId, hash],
      ),
    );
    expect(e.code).toBe('23514');
  });
});
