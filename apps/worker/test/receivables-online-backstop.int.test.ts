import {
  GatewayCredentialService,
  InvoiceService,
  OnlinePaymentService,
  type GatewayMonitor,
} from '@propsquare/application-receivables';
import { OnlinePaymentSystemEntry } from '@propsquare/application-receivables/system-entry';
import {
  GATEWAY_EVENT_RECEIVED_V1,
  GatewayEventReceivedPayloadSchema,
  PaymentFailedPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import { FakePaymentGateway, ReceiptTokenVault, ReceivablesGatewayVault } from '@propsquare/infrastructure-receivables';
import { UuidV7Generator } from '@propsquare/platform';
import type { Actor } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { buildDispatcher } from '../src/composition/build';
import { GatewayEventReceivedHandler } from '../src/receivables/gateway-event.handler';
import { startWorkerDb, type WorkerDb } from './support/db';
import { workerDeps } from './support/deps';
import { fakeParties, flat, receivablesDepsFor, seedBilling, TEST_RECEIVABLES_KEK } from './support/receivables';

/**
 * I5 slice 4 fix pass in the worker over PostgreSQL as ps_app (OQ-141, OQ-143, NFR-08, NFR-13; ADR-0006, ADR-0016 as reworked):
 * the webhook's backstop consumer applies a stored event the inline fast path left (its outbox event parses with the contract),
 * once; a redelivered outbox event changes nothing; an event named under another tenant touches nothing. The sweep fails an
 * order past its window and its payment.failed.v1 parses with the strict contract. Synthetic values only; the fake gateway.
 */
let db: WorkerDb;
const ids = new UuidV7Generator();
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-WORKER-1';

beforeAll(async () => {
  db = await startWorkerDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

async function world() {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const unit = ids.next();
  let now = new Date('2026-11-27T04:30:00.000Z');
  const clock = { now: () => now };
  const fakes = fakeParties([
    {
      tenantId,
      propertyId,
      timezone: 'Asia/Kolkata',
      units: [flat(unit, ids.next(), ids.next())],
      occupants: {},
      members: [],
    },
  ]);
  const { entityId } = await seedBilling(db, { tenantId, propertyId, invoiceDay: 1, runMode: 'auto_post', units: [] });
  const deps = {
    ...receivablesDepsFor(db, clock, fakes),
    gatewaySecrets: new ReceivablesGatewayVault(TEST_RECEIVABLES_KEK),
    flags: { isEnabled: async () => true },
  };
  const actor = (role: 'TENANT_ADMIN' | 'ACCOUNTANT'): Actor => ({
    userId: ids.next(),
    sessionId: ids.next(),
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: propertyId,
    grants: [{ role, tenantId, propertyId: role === 'TENANT_ADMIN' ? null : propertyId }],
  });
  const meta = { requestId: ids.next(), ip: '203.0.113.20', userAgent: null };
  const k = () => ({ key: `w-${ids.next()}`, requestHash: ids.next() });
  const credentialId = (
    (await new GatewayCredentialService(deps).put(
      actor('TENANT_ADMIN'),
      propertyId,
      entityId,
      {
        keyId: 'rzp_test_SYNTHWRK1',
        keySecret: 'SYNTH-KEY-SECRET-WRK',
        webhookSecret: WEBHOOK_SECRET,
        idempotency: k(),
      },
      meta,
    )) as { ok: true; value: { body: { credentialId: string } } }
  ).value.body.credentialId;
  const invoice = (await new InvoiceService(deps).create(
    actor('TENANT_ADMIN'),
    propertyId,
    {
      target: { unitId: unit },
      lines: [{ description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 0, amountMinor: 100_000 }],
    },
    k(),
    meta,
  )) as { ok: true; value: { body: { id: string } } };
  const gateway = new FakePaymentGateway(deps.gatewaySecrets);
  const alerts: string[] = [];
  const monitor: GatewayMonitor = { count: () => undefined, alert: (n) => void alerts.push(n) };
  const tokens = new ReceiptTokenVault(TEST_RECEIVABLES_KEK);
  const svc = new OnlinePaymentService(
    deps,
    tokens,
    { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) },
    gateway,
    monitor,
  );
  const order = (await svc.createOrder(
    actor('ACCOUNTANT'),
    propertyId,
    { invoiceIds: [invoice.value.body.id], amountMinor: null },
    k(),
    meta,
  )) as { ok: true; value: { body: { paymentId: string; accountId: string; checkout: { orderId: string } } } };
  return {
    tenantId,
    propertyId,
    credentialId,
    gateway,
    svc,
    meta,
    o: order.value.body,
    system: new OnlinePaymentSystemEntry(deps, tokens, gateway, monitor),
    setNow: (d: string) => (now = new Date(d)),
  };
}

const rows = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await db.superPool.query(text, params)).rows as T[];
const envelopeOf = async (aggregateId: string, type: string): Promise<EventEnvelope> => {
  const [r] = await rows<{ id: string; tenant_id: string; property_id: string; payload: unknown }>(
    `SELECT id, tenant_id, property_id, payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2`,
    [aggregateId, type],
  );
  return {
    id: r!.id,
    type,
    occurredAt: '2026-11-27T04:30:00.000Z',
    tenantId: r!.tenant_id,
    propertyId: r!.property_id,
    aggregateId,
    payload: r!.payload,
  } as EventEnvelope;
};

describe('OQ-143 the backstop consumer applies a stored webhook event once', () => {
  it('OQ-143 / ADR-0006: an event the inline path could not apply is applied by the consumer, once; a redelivery changes nothing', async () => {
    const w = await world();
    const paid = await w.gateway.checkout(w.o.checkout.orderId);
    const d = w.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const holder = await db.superPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM receivables.billable_account WHERE id = $1 FOR UPDATE`, [w.o.accountId]);
      const r = await w.svc.handleWebhook(
        {
          tenantId: w.tenantId,
          credentialId: w.credentialId,
          rawBody: d.rawBody,
          signature: d.signature,
          eventId: d.eventId,
        },
        w.meta,
      );
      expect(r).toEqual({ ok: true, value: { status: 200, outcome: 'stored' } });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const [e] = await rows<{ id: string }>(
      `SELECT id FROM receivables.gateway_event WHERE gateway_credential_id = $1`,
      [w.credentialId],
    );
    const env = await envelopeOf(e!.id, GATEWAY_EVENT_RECEIVED_V1);
    expect(GatewayEventReceivedPayloadSchema.safeParse(env.payload).success).toBe(true);
    const handler = new GatewayEventReceivedHandler(w.system);
    await handler.handle(env);
    await handler.handle(env);
    const [p] = await rows<{ state: string }>(`SELECT state FROM receivables.payment WHERE id = $1`, [w.o.paymentId]);
    expect(p!.state).toBe('success');
    expect(await rows(`SELECT id FROM receivables.receipt WHERE payment_id = $1`, [w.o.paymentId])).toHaveLength(1);
    const [ev] = await rows<{ outcome: string }>(`SELECT outcome FROM receivables.gateway_event WHERE id = $1`, [
      e!.id,
    ]);
    expect(ev!.outcome).toBe('applied');
  });

  it('@isolation NFR-08: the consumer of an event naming another tenant touches nothing and fails (dead-lettered, never applied)', async () => {
    const a = await world();
    const b = await world();
    const paid = await a.gateway.checkout(a.o.checkout.orderId);
    const d = a.gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const holder = await db.superPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM receivables.billable_account WHERE id = $1 FOR UPDATE`, [a.o.accountId]);
      await a.svc.handleWebhook(
        {
          tenantId: a.tenantId,
          credentialId: a.credentialId,
          rawBody: d.rawBody,
          signature: d.signature,
          eventId: d.eventId,
        },
        a.meta,
      );
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const [e] = await rows<{ id: string }>(
      `SELECT id FROM receivables.gateway_event WHERE gateway_credential_id = $1`,
      [a.credentialId],
    );
    const env = await envelopeOf(e!.id, GATEWAY_EVENT_RECEIVED_V1);
    const forged = { ...env, tenantId: b.tenantId, propertyId: b.propertyId };
    await expect(new GatewayEventReceivedHandler(b.system).handle(forged)).rejects.toThrow();
    const [p] = await rows<{ state: string }>(`SELECT state FROM receivables.payment WHERE id = $1`, [a.o.paymentId]);
    expect(p!.state).toBe('initiated');
  });
});

describe('OQ-141 the sweep in the worker', () => {
  it('OQ-141 / NFR-13: an order past its window with no capture is failed; payment.failed.v1 parses with its strict contract', async () => {
    const w = await world();
    w.setNow('2026-11-28T04:30:00.000Z');
    expect(await w.system.sweepTenant(w.tenantId, 'sweep-worker')).toMatchObject({ failed: 1 });
    const env = await envelopeOf(w.o.paymentId, 'receivables.payment.failed.v1');
    expect(PaymentFailedPayloadSchema.safeParse(env.payload).success).toBe(true);
  });
});

// ---- I7 slice 5 fix pass (owner ruling R32 / OQ-390): the payment-failed notice from a signed failed webhook ----
describe('OQ-390 COM-02 the payment-failed notice driven by the gateway', () => {
  it('OQ-390 / COM-02: a signed payment.failed webhook, then the sweep, gives payment.failed.v1; the catalogue consumer asks to tell its opener', async () => {
    const w = await world();
    const failed = await w.gateway.checkout(w.o.checkout.orderId, { status: 'failed' });
    const d = w.gateway.webhook('payment.failed', failed.payment, WEBHOOK_SECRET);
    await w.svc.handleWebhook(
      {
        tenantId: w.tenantId,
        credentialId: w.credentialId,
        rawBody: d.rawBody,
        signature: d.signature,
        eventId: d.eventId,
      },
      w.meta,
    );
    w.setNow('2026-11-28T04:30:00.000Z');
    expect(await w.system.sweepTenant(w.tenantId, 'sweep-oq-390')).toMatchObject({ failed: 1 });
    const env = await envelopeOf(w.o.paymentId, 'receivables.payment.failed.v1');
    const dispatcher = buildDispatcher({ ...workerDeps(db, randomBytes(32)), catalogueNotices: true });
    await dispatcher.dispatch(env);
    const [opener] = await rows<{ recorded_by: string }>(`SELECT recorded_by FROM receivables.payment WHERE id = $1`, [
      w.o.paymentId,
    ]);
    const asks = await rows<{ payload: { templateKey: string; recipient: unknown; data: Record<string, unknown> } }>(
      `SELECT payload FROM receivables.outbox_event WHERE type = 'receivables.notification.requested.v1' AND tenant_id = $1`,
      [w.tenantId],
    );
    const ask = asks.map((r) => r.payload).find((p) => p.templateKey === 'receivables.payment.failed');
    expect(ask?.recipient).toEqual({ kind: 'user', userId: opener!.recorded_by });
    expect(ask?.data.paymentId).toBe(w.o.paymentId);
  });
});
