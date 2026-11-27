import {
  CollectingEntityService,
  GatewayCredentialService,
  GATEWAY_EVENT_UNPROCESSED_ALERT,
  OnlinePaymentService,
  PaymentService,
  type GatewayMonitor,
  type InstrumentUploadSigner,
} from '@propsquare/application-receivables';
import { InvoiceReconciliation, OnlinePaymentSystemEntry } from '@propsquare/application-receivables/system-entry';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakePaymentGateway } from '../src/fake-payment-gateway';
import { razorpayWebhookSignature } from '../src/razorpay-gateway';
import { ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { BANK, makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 4 fix pass over PostgreSQL as ps_app with RLS (OQ-141 to OQ-148, PAY-01, PAY-03, BR-PAY-02, BR-PAY-03, BR-MNY-04,
 * NFR-08, NFR-13; ADR-0011 addendum C, ADR-0016 as reworked; architect m3, m4, m11, m12). An attempt failure never fails the
 * order; the sweep fails it only past its window and when the gateway shows no capture, and a later capture still posts under
 * the entity the order was opened with; a second capture or another amount is its own payment straight to advance, flagged;
 * the webhook is one lookup in the named tenant, stored with its outbox event before the answer, applied inline when it can and
 * otherwise by the backstop; dedupe on the payload hash; no row for a bad signature; an order that is not ours is ignored; the
 * projection keeps the wider non-personal fields; online payments may carry no invoice; credentials are immutable. BR-MNY-04
 * after every money scenario. Synthetic values only; no real gateway is reached.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-27T10:00:00';
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-FIX-0001';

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
let seq = 0;
const key = () => `fix-${ids.next()}-${++seq}`;
const idem = (k = key()) => ({ key: k, requestHash: `h-${k}` });
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
const META = { requestId: 'req-fix', ip: '203.0.113.9', userAgent: null };

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly entityId: string;
  readonly entityVersion: number;
  readonly unit: string;
  readonly credentialId: string;
  readonly gateway: FakePaymentGateway;
  readonly svc: OnlinePaymentService;
  readonly system: OnlinePaymentSystemEntry;
  readonly offline: PaymentService;
  readonly monitor: { counts: string[]; alerts: { name: string; attrs: Record<string, string> }[] };
  readonly staff: (role: 'ACCOUNTANT' | 'TENANT_ADMIN') => Actor;
}

async function fixture(world?: TestWorld): Promise<Fixture> {
  const w = world ?? makeWorld(db, IST_DAY);
  const property = w.property();
  const created = value(await w.create(property)).body;
  const unit = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'vacant', code: 'F-101' });
  const credentialId = value(
    await new GatewayCredentialService(w.deps).put(
      w.admin,
      property,
      created.id,
      {
        keyId: 'rzp_test_SYNTHFIX1',
        keySecret: 'SYNTH-KEY-SECRET-FIX',
        webhookSecret: WEBHOOK_SECRET,
        idempotency: idem(),
      },
      w.meta,
    ),
  ).body.credentialId as string;
  const gateway = new FakePaymentGateway(w.deps.gatewaySecrets);
  const monitor = { counts: [] as string[], alerts: [] as { name: string; attrs: Record<string, string> }[] };
  const sink: GatewayMonitor = {
    count: (m) => void monitor.counts.push(m),
    alert: (name, attrs) => void monitor.alerts.push({ name, attrs: { ...attrs } }),
  };
  return {
    w,
    property,
    entityId: created.id,
    entityVersion: created.version,
    unit,
    credentialId,
    gateway,
    svc: new OnlinePaymentService(w.deps, vault, noFacts, gateway, sink),
    system: new OnlinePaymentSystemEntry(w.deps, vault, gateway, sink),
    offline: new PaymentService(w.deps, vault, noFacts, uploads),
    monitor,
    staff: (role) => w.actor(role, role === 'TENANT_ADMIN' ? null : property),
  };
}

async function invoice(f: Fixture) {
  const k = key();
  return value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      { target: { unitId: f.unit }, lines: [{ ...LINE }] },
      { key: k, requestHash: `h-${k}` },
      f.w.meta,
    ),
  ).body;
}

const order = async (f: Fixture, invoiceIds: string[]) =>
  value(await f.svc.createOrder(f.staff('ACCOUNTANT'), f.property, { invoiceIds, amountMinor: null }, idem(), f.w.meta))
    .body;

const deliver = (
  f: Fixture,
  d: { rawBody: Uint8Array; signature: string; eventId: string | null },
  credentialId = f.credentialId,
) =>
  f.svc.handleWebhook(
    { tenantId: f.w.tenant, credentialId, rawBody: d.rawBody, signature: d.signature, eventId: d.eventId },
    META,
  );

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}
const accountId = async (f: Fixture) =>
  (
    await rows<{ id: string }>(`SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`, [
      f.property,
      f.unit,
    ])
  )[0]!.id;
const paymentRow = async (id: string) =>
  (
    await rows<{ state: string; gateway_payment_id: string | null; collecting_entity_id: string }>(
      `SELECT state, gateway_payment_id, collecting_entity_id FROM receivables.payment WHERE id = $1`,
      [id],
    )
  )[0]!;
const paymentsOfOrder = (orderId: string) =>
  rows<{ id: string; state: string; capture_review: string | null; amount: string; invoices: unknown }>(
    `SELECT id, state, capture_review, amount_minor::text AS amount, order_invoice_ids AS invoices FROM receivables.payment
      WHERE gateway_order_id = $1 ORDER BY created_at, id`,
    [orderId],
  );
const outboxTypes = async (aggregate: string) =>
  (
    await rows<{ type: string }>(`SELECT type FROM receivables.outbox_event WHERE aggregate_id = $1 ORDER BY id`, [
      aggregate,
    ])
  ).map((r) => r.type);
const eventsOf = (credentialId: string) =>
  rows<{
    id: string;
    gateway_event_id: string;
    payload: Record<string, unknown> | null;
    outcome: string | null;
    needs_review: boolean;
    processed_at: Date | null;
  }>(
    `SELECT id, gateway_event_id, payload, outcome, needs_review, processed_at FROM receivables.gateway_event
      WHERE gateway_credential_id = $1 ORDER BY received_at, id`,
    [credentialId],
  );
const receiptsOf = (payment: string) =>
  rows<{ number: string; collecting_entity_id: string }>(
    `SELECT number, collecting_entity_id FROM receivables.receipt WHERE payment_id = $1`,
    [payment],
  );
const invoiceStatus = async (id: string) =>
  (await rows<{ status: string }>(`SELECT status FROM receivables.invoice WHERE id = $1`, [id]))[0]!.status;
const lotsOf = (payment: string) =>
  rows<{ original: string; origin: string }>(
    `SELECT original_minor::text AS original, origin FROM receivables.advance_credit WHERE ref_id = $1`,
    [payment],
  );
const sqlState = async (p: Promise<unknown>): Promise<{ code?: string }> => {
  try {
    await p;
    return {};
  } catch (e) {
    return e as { code?: string };
  }
};

/** BR-MNY-04 / R-01: caches equal the ledger and the reconciliation finds nothing. */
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

describe('OQ-141 an attempt failure never fails the order; the sweep fails it past its window', () => {
  it('OQ-141: payment.failed is recorded as attempt_failed and counted; the order stays initiated; the retry captures and posts', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    const failed = await f.gateway.checkout(o.checkout.orderId, { status: 'failed' });
    expect(value(await deliver(f, f.gateway.webhook('payment.failed', failed.payment, WEBHOOK_SECRET)))).toEqual({
      status: 200,
      outcome: 'attempt_failed',
    });
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'initiated' });
    expect(await outboxTypes(o.paymentId)).toEqual([]);
    expect(f.monitor.counts).toContain('receivables_online_payment_failed');
    const paid = await f.gateway.checkout(o.checkout.orderId);
    expect(value(await deliver(f, f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).outcome).toBe(
      'applied',
    );
    expect(await paymentRow(o.paymentId)).toMatchObject({
      state: 'success',
      gateway_payment_id: paid.payment.paymentId,
    });
    expect(await invoiceStatus(inv.id)).toBe('paid');
    await expectBooks(f, 'attempt then capture');
  });

  it('OQ-141: the sweep leaves an order inside its window alone and fails it after, with payment.failed.v1, once', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    await f.gateway.checkout(o.checkout.orderId, { status: 'failed' });
    f.w.setTime('2026-11-28T09:59:00');
    expect(await f.system.sweepTenant(f.w.tenant, 'sweep-1')).toMatchObject({ failed: 0 });
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'initiated' });
    f.w.setTime('2026-11-28T10:00:00');
    expect(await f.system.sweepTenant(f.w.tenant, 'sweep-2')).toMatchObject({ failed: 1, captured: 0 });
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'failed' });
    expect(await outboxTypes(o.paymentId)).toEqual(['receivables.payment.failed.v1']);
    expect(f.monitor.counts).toContain('receivables_online_order_failed');
    expect(await f.system.sweepTenant(f.w.tenant, 'sweep-3')).toMatchObject({ failed: 0 });
    expect(await outboxTypes(o.paymentId)).toEqual(['receivables.payment.failed.v1']);
  });

  it('OQ-141: the window is the stored setting online_order_validity_minutes (default 1440)', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    const [d] = await rows<{ m: number }>(
      `SELECT online_order_validity_minutes AS m FROM receivables.property_billing WHERE property_id = $1`,
      [f.property],
    );
    expect(d!.m).toBe(1440);
    await db.superPool.query(
      `UPDATE receivables.property_billing SET online_order_validity_minutes = 30 WHERE property_id = $1`,
      [f.property],
    );
    const out = await sqlState(
      db.superPool.query(
        `UPDATE receivables.property_billing SET online_order_validity_minutes = 5 WHERE property_id = $1`,
        [f.property],
      ),
    );
    expect(out.code).toBe('23514');
    f.w.setTime('2026-11-27T10:31:00');
    expect(await f.system.sweepTenant(f.w.tenant, 'sweep-w')).toMatchObject({ failed: 1 });
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'failed' });
  });

  it('OQ-141: the sweep applies a capture the gateway holds (no webhook arrived) and waits while a payment is authorized', async () => {
    const f = await fixture();
    const a = await invoice(f);
    const b = await invoice(f);
    const oa = await order(f, [a.id]);
    const ob = await order(f, [b.id]);
    await f.gateway.checkout(oa.checkout.orderId);
    await f.gateway.checkout(ob.checkout.orderId, { status: 'authorized' });
    f.w.setTime('2026-11-28T11:00:00');
    expect(await f.system.sweepTenant(f.w.tenant, 'sweep-c')).toMatchObject({ captured: 1, waiting: 1, failed: 0 });
    expect(await paymentRow(oa.paymentId)).toMatchObject({ state: 'success' });
    expect(await invoiceStatus(a.id)).toBe('paid');
    expect(await paymentRow(ob.paymentId)).toMatchObject({ state: 'initiated' });
    await expectBooks(f, 'sweep capture');
  });

  it('ADR-0011 addendum C / OQ-142 / ADR-0015 addendum E: a failed order no longer blocks an entity change; its late capture posts under the entity it was opened with (paid meanwhile: advance)', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    // The invoice is paid in cash meanwhile, so no balance blocks the change (ADR-0015 addendum A).
    value(
      await f.offline.recordOffline(
        f.staff('ACCOUNTANT'),
        f.property,
        {
          accountId: await accountId(f),
          mode: 'cash',
          amountMinor: 118_000n,
          paymentDate: '2026-11-27' as LocalDate,
          reference: null,
          bankName: null,
          allocations: null,
        },
        idem(),
        f.w.meta,
      ),
    );
    f.w.setTime('2026-11-28T10:30:00');
    await f.system.sweepTenant(f.w.tenant, 'sweep-e');
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'failed' });
    const successor = await new CollectingEntityService(f.w.deps).create(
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
    expect(successor.ok, JSON.stringify(successor)).toBe(true);
    f.w.setTime('2026-12-15T10:00:00');
    const paid = await f.gateway.checkout(o.checkout.orderId);
    expect(value(await deliver(f, f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).outcome).toBe(
      'applied',
    );
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'success', collecting_entity_id: f.entityId });
    const [receipt] = await receiptsOf(o.paymentId);
    expect(receipt!.collecting_entity_id).toBe(f.entityId);
    // BR-PAY-03: the invoice was paid meanwhile, so the late capture is the payment's advance.
    expect(await lotsOf(o.paymentId)).toEqual([{ original: '118000', origin: 'payment_overpayment' }]);
    await expectBooks(f, 'late capture');
  });
});

describe('OQ-142 captured money always reaches the ledger', () => {
  it('OQ-142: a second capture on a paid order is its own payment straight to advance, with a receipt, flagged and alerted', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    const first = await f.gateway.checkout(o.checkout.orderId);
    await deliver(f, f.gateway.webhook('payment.captured', first.payment, WEBHOOK_SECRET));
    const second = await f.gateway.checkout(o.checkout.orderId);
    expect(value(await deliver(f, f.gateway.webhook('payment.captured', second.payment, WEBHOOK_SECRET))).outcome).toBe(
      'second_capture',
    );
    const pays = await paymentsOfOrder(o.checkout.orderId);
    expect(pays.map((p) => [p.state, p.capture_review, p.amount, p.invoices])).toEqual([
      ['success', null, '118000', [inv.id]],
      ['success', 'second_capture', '118000', null],
    ]);
    expect(await lotsOf(pays[1]!.id)).toEqual([{ original: '118000', origin: 'payment_overpayment' }]);
    expect(await receiptsOf(pays[1]!.id)).toHaveLength(1);
    expect((await eventsOf(f.credentialId)).map((e) => [e.outcome, e.needs_review])).toEqual([
      ['applied', false],
      ['second_capture', true],
    ]);
    expect(f.monitor.alerts.map((a) => a.attrs.outcome)).toEqual(['second_capture']);
    await expectBooks(f, 'second capture');
  });

  it('OQ-142: another amount is its own payment to advance (flagged); the order stays open; another currency is flagged and never posted', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    const less = await f.gateway.checkout(o.checkout.orderId, { amountMinor: 100_000n });
    expect(value(await deliver(f, f.gateway.webhook('payment.captured', less.payment, WEBHOOK_SECRET))).outcome).toBe(
      'amount_mismatch',
    );
    const pays = await paymentsOfOrder(o.checkout.orderId);
    expect(pays.map((p) => [p.state, p.capture_review, p.amount])).toEqual([
      ['initiated', null, '118000'],
      ['success', 'amount_mismatch', '100000'],
    ]);
    expect(await lotsOf(pays[1]!.id)).toEqual([{ original: '100000', origin: 'payment_overpayment' }]);
    const usd = f.gateway.webhook(
      'payment.captured',
      { ...less.payment, paymentId: 'pay_SYNTHUSD000001', currency: 'USD' },
      WEBHOOK_SECRET,
    );
    expect(value(await deliver(f, usd)).outcome).toBe('currency_mismatch');
    expect(await paymentsOfOrder(o.checkout.orderId)).toHaveLength(2);
    await expectBooks(f, 'amount mismatch');
  });

  it('OQ-142: verification applies and flags exactly as the webhook, for any state (a failed order’s capture posts)', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    f.w.setTime('2026-11-28T10:30:00');
    await f.system.sweepTenant(f.w.tenant, 'sweep-v');
    const paid = await f.gateway.checkout(o.checkout.orderId);
    const v = value(
      await f.svc.verify(
        f.staff('ACCOUNTANT'),
        f.property,
        o.paymentId,
        { gatewayPaymentId: paid.payment.paymentId },
        idem(),
        f.w.meta,
      ),
    );
    expect(v.body).toMatchObject({ state: 'success', receipt: { state: 'issued' } });
    const extra = await f.gateway.checkout(o.checkout.orderId, { amountMinor: 5_000n });
    value(
      await f.svc.verify(
        f.staff('ACCOUNTANT'),
        f.property,
        o.paymentId,
        { gatewayPaymentId: extra.payment.paymentId },
        idem(),
        f.w.meta,
      ),
    );
    expect((await paymentsOfOrder(o.checkout.orderId)).map((p) => p.capture_review)).toEqual([null, 'amount_mismatch']);
    expect(f.monitor.alerts.map((a) => a.attrs.outcome)).toEqual(['amount_mismatch']);
    await expectBooks(f, 'verify any state');
  });

  it('OQ-142 / OQ-143: a lock wait leaves the stored event unprocessed (200 stored); the backstop applies it once; its age is alerted', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const account = await accountId(f);
    const o = await order(f, [inv.id]);
    const paid = await f.gateway.checkout(o.checkout.orderId);
    const d = f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const holder = await db.superPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM receivables.billable_account WHERE id = $1 FOR UPDATE`, [account]);
      expect(value(await deliver(f, d))).toEqual({ status: 200, outcome: 'stored' });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const [e] = await eventsOf(f.credentialId);
    expect(e).toMatchObject({ processed_at: null, outcome: null });
    expect(await outboxTypes(e!.id)).toEqual(['receivables.gateway-event.received.v1']);
    expect(f.monitor.counts).toContain('receivables_gateway_event_apply_failed');
    f.w.setTime('2026-11-27T10:16:00');
    await f.system.sweepTenant(f.w.tenant, 'sweep-age');
    expect(f.monitor.alerts).toContainEqual(
      expect.objectContaining({
        name: GATEWAY_EVENT_UNPROCESSED_ALERT,
        attrs: expect.objectContaining({ count: '1' }),
      }),
    );
    expect(await f.system.applyStoredEvent(f.w.tenant, f.property, e!.id, 'backstop-1')).toBe('applied');
    expect(await f.system.applyStoredEvent(f.w.tenant, f.property, e!.id, 'backstop-2')).toBe('duplicate');
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'success' });
    expect(await receiptsOf(o.paymentId)).toHaveLength(1);
    await expectBooks(f, 'backstop');
  });
});

describe('OQ-143 / OQ-144 / OQ-146 storage and recognition of webhook events', () => {
  it('m3: the same body under another event id is stored once; a signed delivery with no event id is kept under a synthetic id', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    const paid = await f.gateway.checkout(o.checkout.orderId);
    const d = f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    value(await deliver(f, { ...d, eventId: null }));
    expect(value(await deliver(f, { ...d, eventId: 'evt_SYNTHOTHER0001' })).outcome).toBe('duplicate');
    const events = await eventsOf(f.credentialId);
    expect(events).toHaveLength(1);
    expect(events[0]!.gateway_event_id).toMatch(/^sha256-[0-9a-f]{57}$/);
    await expectBooks(f, 'dedupe');
  });

  it('m4: a bad signature writes no row at all', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    const paid = await f.gateway.checkout(o.checkout.orderId);
    const r = await deliver(f, f.gateway.webhook('payment.captured', paid.payment, 'NOT-THE-SECRET'));
    expect(!r.ok && r.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    expect(await eventsOf(f.credentialId)).toEqual([]);
  });

  it('OQ-146: an order whose notes name another property is ignored, not flagged; our notes with no payment are flagged', async () => {
    const f = await fixture();
    const other = {
      paymentId: 'pay_SYNTHOTHER0001',
      orderId: 'order_SYNTHOTHER001',
      amountMinor: 1_000n,
      currency: 'INR',
      status: 'captured',
      orderRef: { paymentId: ids.next(), propertyId: ids.next() },
    };
    expect(value(await deliver(f, f.gateway.webhook('payment.captured', other, WEBHOOK_SECRET))).outcome).toBe(
      'ignored',
    );
    const ours = {
      ...other,
      paymentId: 'pay_SYNTHOURS00001',
      orderRef: { paymentId: ids.next(), propertyId: f.property },
    };
    expect(value(await deliver(f, f.gateway.webhook('payment.captured', ours, WEBHOOK_SECRET))).outcome).toBe(
      'unknown_order',
    );
    expect((await eventsOf(f.credentialId)).map((e) => [e.outcome, e.needs_review])).toEqual([
      ['ignored', false],
      ['unknown_order', true],
    ]);
    expect(f.monitor.alerts.map((a) => a.attrs.outcome)).toEqual(['unknown_order']);
  });

  it('m11 / OQ-115: an order of the same property under another credential is not applied at this credential (ignored)', async () => {
    const f = await fixture();
    const g = await fixture(f.w);
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    const paid = await f.gateway.checkout(o.checkout.orderId);
    expect(
      value(await deliver(g, f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET), g.credentialId))
        .outcome,
    ).toBe('ignored');
    expect(await paymentRow(o.paymentId)).toMatchObject({ state: 'initiated' });
  });

  it('OQ-144: the stored projection keeps the method, the captured flag and our order reference, nothing personal', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    const paid = await f.gateway.checkout(o.checkout.orderId);
    await deliver(f, f.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET));
    const [e] = await eventsOf(f.credentialId);
    expect(e!.payload).toMatchObject({
      payment: {
        method: 'upi',
        captured: true,
        orderRef: { paymentId: o.paymentId, propertyId: f.property },
      },
    });
    const text = JSON.stringify(e!.payload);
    for (const pii of ['payer@example.invalid', '+910000000000', 'synthetic.payer@upi', 'email', 'contact', 'vpa'])
      expect(text).not.toContain(pii);
  });
});

describe('@isolation NFR-08 the webhook lookup is one tenant’s, under RLS', () => {
  it('@isolation NFR-08: a credential is found only in its own tenant; another tenant’s id names nothing', async () => {
    const a = await fixture();
    const b = await fixture();
    expect(await a.w.deps.uow.gatewayCredentialInTenant!(a.w.tenant, a.credentialId)).toMatchObject({
      propertyId: a.property,
      credential: { id: a.credentialId },
    });
    expect(await a.w.deps.uow.gatewayCredentialInTenant!(a.w.tenant, b.credentialId)).toBeNull();
    const r = await a.svc.handleWebhook(
      {
        tenantId: a.w.tenant,
        credentialId: b.credentialId,
        rawBody: new Uint8Array([1]),
        signature: null,
        eventId: null,
      },
      META,
    );
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
    expect(await eventsOf(b.credentialId)).toEqual([]);
  });

  it('@isolation NFR-08: the sweep of tenant A never reads or fails tenant B’s orders', async () => {
    const a = await fixture();
    const b = await fixture();
    const inv = await invoice(b);
    const ob = await order(b, [inv.id]);
    a.w.setTime('2026-11-29T10:00:00');
    expect(await a.system.sweepTenant(a.w.tenant, 'sweep-iso')).toMatchObject({ failed: 0, captured: 0 });
    expect(await a.w.deps.uow.initiatedOnlineOrders!(a.w.tenant, new Date('2030-01-01T00:00:00Z'), 100)).toEqual([]);
    expect(await paymentRow(ob.paymentId)).toMatchObject({ state: 'initiated' });
  });
});

describe('Migrations 0066 to 0069 (OQ-141, OQ-142, OQ-144, OQ-147, OQ-148)', () => {
  it('0066 / OQ-147: an online payment may carry no invoice, with an optional purpose and booking reference; an I5 order says invoices', async () => {
    const f = await fixture();
    const inv = await invoice(f);
    const o = await order(f, [inv.id]);
    const [p] = await rows<Record<string, unknown>>(`SELECT * FROM receivables.payment WHERE id = $1`, [o.paymentId]);
    expect(p).toMatchObject({ purpose: 'invoices', booking_reference: null, opened_by: 'staff', capture_review: null });
    const insert = (purpose: string | null, booking: string | null) =>
      sqlState(
        db.superPool.query(
          `INSERT INTO receivables.payment (id, tenant_id, property_id, account_id, collecting_entity_id, channel, mode, state,
             amount_minor, payment_date, gateway_credential_id, gateway_order_id, purpose, booking_reference)
           VALUES ($1, $2, $3, $4, $5, 'online', 'online', 'initiated', 1, $6, $7, $8, $9, $10)`,
          [
            ids.next(),
            f.w.tenant,
            f.property,
            p!.account_id,
            p!.collecting_entity_id,
            '2026-11-27' as LocalDate,
            f.credentialId,
            `order_SYNTHB${String(++seq).padStart(8, '0')}`,
            purpose,
            booking,
          ],
        ),
      );
    expect(await insert('booking', ids.next())).toEqual({});
    expect((await insert('rent', null)).code).toBe('23514');
    expect((await insert('invoices', ids.next())).code).toBe('23514');
    const fixed = await sqlState(
      db.superPool.query(`UPDATE receivables.payment SET purpose = 'booking' WHERE id = $1`, [o.paymentId]),
    );
    expect(fixed.code).toBe('23514');
  });

  it('0068 / OQ-148: a credential’s tenant, property and collecting entity are fixed and a credential is never deleted', async () => {
    const f = await fixture();
    for (const [column, v] of [
      ['tenant_id', ids.next()],
      ['property_id', ids.next()],
      ['collecting_entity_id', ids.next()],
    ] as const) {
      const e = await sqlState(
        db.superPool.query(`UPDATE receivables.gateway_credential SET ${column} = $2 WHERE id = $1`, [
          f.credentialId,
          v,
        ]),
      );
      expect(e.code, column).toBe('23514');
    }
    const deleted = await sqlState(
      db.superPool.query(`DELETE FROM receivables.gateway_credential WHERE id = $1`, [f.credentialId]),
    );
    expect(deleted.code).toBeDefined();
    expect(await rows(`SELECT id FROM receivables.gateway_credential WHERE id = $1`, [f.credentialId])).toHaveLength(1);
  });

  it('0067: one signed event per credential and payload hash; the new outcomes are accepted', async () => {
    const f = await fixture();
    const hash = razorpayWebhookSignature(new Uint8Array([7]), 'z');
    const insert = (eventId: string, outcome: string | null) =>
      sqlState(
        db.superPool.query(
          `INSERT INTO receivables.gateway_event (id, tenant_id, property_id, gateway_credential_id, gateway_event_id, signature_valid,
             payload_hash, received_at, processed_at, outcome)
           VALUES ($1, $2, $3, $4, $5, true, $6, now(), CASE WHEN $7::text IS NULL THEN NULL ELSE now() END, $7)`,
          [ids.next(), f.w.tenant, f.property, f.credentialId, eventId, hash, outcome],
        ),
      );
    expect(await insert('evt_SYNTHHASH0001', 'attempt_failed')).toEqual({});
    expect((await insert('evt_SYNTHHASH0002', null)).code).toBe('23505');
    const other = razorpayWebhookSignature(new Uint8Array([8]), 'z');
    expect(
      await sqlState(
        db.superPool.query(
          `INSERT INTO receivables.gateway_event (id, tenant_id, property_id, gateway_credential_id, gateway_event_id, signature_valid,
             payload_hash, received_at, processed_at, outcome)
           VALUES ($1, $2, $3, $4, 'evt_SYNTHHASH0003', true, $5, now(), now(), 'currency_mismatch')`,
          [ids.next(), f.w.tenant, f.property, f.credentialId, other],
        ),
      ),
    ).toEqual({});
  });
});
