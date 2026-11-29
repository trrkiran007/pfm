import type { FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import {
  acceptInviteRaw,
  buildWorld,
  createProperty,
  freshToken,
  switchTo,
  type TenantWorld,
  type World,
} from './support/world';

/**
 * I5 slice 4 fix pass over HTTP (OQ-141 to OQ-146, PAY-01, PAY-03, PAY-08, BR-ACC-01, BR-ACC-02, API-05, NFR-07, NFR-08,
 * NFR-13; ADR-0007, ADR-0016 as reworked; contract-tester D4 and F10, architect m3, m4, m8): the webhook at
 * /api/v1/webhooks/payments/razorpay/{tenantId}/{credentialId} (unknown tenant or credential 404, a malformed path 400, no 426
 * for an old client, a bad signature stores nothing, a suspended tenant's capture still posts, a per-source limit); the coverage
 * the contract tester found missing: verification and the consumer's pay route over HTTP (validation, missing key, replay, reuse,
 * roles, another property and another tenant with a denial row), 422 GATEWAY_NOT_CONFIGURED and 429 over HTTP. Every answer
 * against the documented statuses and codes. Synthetic values only; the fake gateway.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let P2: string;
let P3: string;
let credentialId: string;
let gateway: FakePaymentGateway;
const units: Record<string, string> = {};
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S4F-0001';

const order = (token: string, body: unknown, key: string | null = newKey(h), p = P) =>
  h.req('post', `/properties/${p}/payments/online/orders`, {
    token,
    body,
    headers: key ? { 'Idempotency-Key': key } : {},
  });
const verify = (token: string, paymentId: string, body: unknown, key: string | null = newKey(h), p = P) =>
  h.req('post', `/properties/${p}/payments/${paymentId}/verify`, {
    token,
    body,
    headers: key ? { 'Idempotency-Key': key } : {},
  });
const payMine = (token: string, invoiceId: string, body: unknown = {}, key: string | null = newKey(h)) =>
  h.req('post', `/me/invoices/${invoiceId}/pay`, {
    token,
    body,
    query: { propertyId: P },
    headers: key ? { 'Idempotency-Key': key } : {},
  });
const verifyMine = (token: string, paymentId: string, body: unknown, key: string | null = newKey(h)) =>
  h.req('post', `/me/payments/${paymentId}/verify`, {
    token,
    body,
    query: { propertyId: P },
    headers: key ? { 'Idempotency-Key': key } : {},
  });
const hook = (
  path: { tenantId: string; credentialId: string },
  d: { rawBody: Uint8Array; signature: string | null; eventId: string | null },
  extra: Record<string, string> = {},
) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extra };
  if (d.signature !== null) headers['x-razorpay-signature'] = d.signature;
  if (d.eventId !== null) headers['x-razorpay-event-id'] = d.eventId;
  return h
    .req('post', `/webhooks/payments/razorpay/${path.tenantId}/${path.credentialId}`, { headers })
    .send(Buffer.from(d.rawBody).toString('utf8'));
};
const own = () => ({ tenantId: a.tenantId, credentialId });
const paymentState = async (id: string) =>
  (await sql<{ state: string }>(h, `SELECT state FROM receivables.payment WHERE id = $1`, [id]))[0]!.state;
const eventCount = async (credential: string) =>
  Number(
    (
      await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM receivables.gateway_event WHERE gateway_credential_id = $1`,
        [credential],
      )
    )[0]!.n,
  );

async function freshInvoice(code: string, p = P): Promise<string> {
  const res = await postInvoice(h, admin, p, unitBody(units[code]!, [LINE]));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function consumerFor(mobile: string, unitCode: string, name: string): Promise<string> {
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,2026-01-01,,yes`].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, csv)).status).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
}

async function setUpProperty(p: string, codes: string[], tower: string) {
  await setLevels(h, p, admin);
  await node(h, p, admin, { name: tower });
  await unitType(h, p, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,${tower},,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${p}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${p}/units`, admin)) units[u.code as string] = u.id as string;
  return (
    await expectStatus(
      await h.req('post', `/properties/${p}/collecting-entities`, {
        token: admin,
        body: { legalName: `Fix Pass Trust ${tower}`, taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  P2 = a.p2;
  gateway = h.built.paymentGateway as FakePaymentGateway;
  const entityId = await setUpProperty(P, ['F-1', 'F-2', 'F-3'], 'Tower F');
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHS4F01', keySecret: 'SYNTH-KEY-SECRET-S4F-0001', webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  expect(cred.body.webhookPath).toBe(`/api/v1/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`);
  // PAY-08: a third residential property of the tenant has a collecting entity but no gateway credential.
  P3 = await createProperty(h, admin, 'Alpha Fix Third');
  await setUpProperty(P3, ['G-1'], 'Tower G');
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('OQ-143 / API-05 the webhook path names the tenant', () => {
  it('OQ-143 / NFR-08: an unknown tenant or another tenant’s path is 404; a malformed path is 400; nothing is stored', async () => {
    const inv = await freshInvoice('F-1');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const paid = await gateway.checkout(o.body.checkout.orderId);
    const d = gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    for (const path of [
      { tenantId: h.ids.next(), credentialId },
      { tenantId: b.tenantId, credentialId },
    ]) {
      const r = await hook(path, d);
      expect(r.status).toBe(404);
      expectDocumented('receiveRazorpayWebhook', r, 'unknown');
    }
    const bad = await hook({ tenantId: 'not-a-tenant', credentialId }, d);
    expect(bad.status).toBe(400);
    expectDocumented('receiveRazorpayWebhook', bad, 'malformed');
    expect(await eventCount(credentialId)).toBe(0);
    expect(await paymentState(o.body.paymentId)).toBe('initiated');
  });

  it('D4 / m8 / API-05: an old or malformed X-Client-Version never stops the webhook (200, applied)', async () => {
    const inv = await freshInvoice('F-1');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const paid = await gateway.checkout(o.body.checkout.orderId);
    const d = gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const old = await hook(own(), d, { 'x-client-version': '0.0.1' });
    expect(old.status, JSON.stringify(old.body)).toBe(200);
    expectDocumented('receiveRazorpayWebhook', old, 'old client');
    const odd = await hook(own(), d, { 'x-client-version': 'razorpay' });
    expect(odd.status).toBe(200);
    expect(await paymentState(o.body.paymentId)).toBe('success');
  });

  it('m4 / NFR-13: a bad signature is 400 and writes no gateway event row', async () => {
    const inv = await freshInvoice('F-1');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const paid = await gateway.checkout(o.body.checkout.orderId);
    const before = await eventCount(credentialId);
    const r = await hook(own(), gateway.webhook('payment.captured', paid.payment, 'NOT-THE-SECRET-S4F'));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    expect(await eventCount(credentialId)).toBe(before);
  });
});

describe('F10 PAY-03 verification over HTTP', () => {
  it('PAY-03 / ADR-0007 / BR-ACC-01: validation, missing key, unknown, roles, another property and tenant, replay and reuse', async () => {
    const inv = await freshInvoice('F-2');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const paid = await gateway.checkout(o.body.checkout.orderId);
    for (const body of [
      {},
      { gatewayPaymentId: 'pay-1' },
      { gatewayPaymentId: paid.payment.paymentId, signature: 'A'.repeat(64) },
      { gatewayPaymentId: paid.payment.paymentId, extra: 1 },
    ]) {
      const r = await verify(a.accountant.accessToken, o.body.paymentId, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expectDocumented('verifyOnlinePayment', r, 'validation');
    }
    const noKey = await verify(
      a.accountant.accessToken,
      o.body.paymentId,
      { gatewayPaymentId: paid.payment.paymentId },
      null,
    );
    expect([noKey.status, noKey.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    const unknown = h.ids.next();
    const unk = await verify(a.accountant.accessToken, unknown, { gatewayPaymentId: paid.payment.paymentId });
    expect(unk.status).toBe(404);
    expect(Number((await denialRows(h, unknown))[0]!.n)).toBe(1);
    const consumer = await verify(a.consumer.accessToken, o.body.paymentId, {
      gatewayPaymentId: paid.payment.paymentId,
    });
    expect(consumer.status).toBe(403);
    const otherProperty = await verify(
      admin,
      o.body.paymentId,
      { gatewayPaymentId: paid.payment.paymentId },
      newKey(h),
      P2,
    );
    expect(otherProperty.status).toBe(404);
    const before = Number((await denialRows(h, o.body.paymentId))[0]!.n);
    const otherTenant = await verify(await freshToken(h, b.admin), o.body.paymentId, {
      gatewayPaymentId: paid.payment.paymentId,
    });
    expect(otherTenant.status).toBe(404);
    expect(Number((await denialRows(h, o.body.paymentId))[0]!.n)).toBeGreaterThan(before);
    const key = newKey(h);
    const first = await verify(
      a.accountant.accessToken,
      o.body.paymentId,
      { gatewayPaymentId: paid.payment.paymentId },
      key,
    );
    const again = await verify(
      a.accountant.accessToken,
      o.body.paymentId,
      { gatewayPaymentId: paid.payment.paymentId },
      key,
    );
    const reuse = await verify(
      a.accountant.accessToken,
      o.body.paymentId,
      { gatewayPaymentId: 'pay_SYNTHOTHER001' },
      key,
    );
    expect([first.status, first.body.state]).toEqual([200, 'success']);
    expect([again.status, again.body.receipt?.id]).toEqual([200, first.body.receipt?.id]);
    expect([reuse.status, reuse.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    for (const r of [noKey, unk, consumer, otherProperty, otherTenant, first, again, reuse])
      expectDocumented('verifyOnlinePayment', r, 'verify');
    expectShape('OnlinePayment', first.body, 'verify');
    const ta = await verify(admin, o.body.paymentId, { gatewayPaymentId: paid.payment.paymentId });
    expect([ta.status, ta.body.state]).toEqual([200, 'success']);
  });
});

describe('F10 BR-ACC-02 the consumer’s pay and verify over HTTP', () => {
  it('BR-ACC-02 / ADR-0007: replay, reuse, validation, staff roles, another tenant’s consumer, verifyMine replay and reuse', async () => {
    const resident = await consumerFor('+919800000961', 'F-3', 'Fix Pass Resident');
    const inv = await freshInvoice('F-3');
    const key = newKey(h);
    const first = await payMine(resident, inv, {}, key);
    const again = await payMine(resident, inv, {}, key);
    const reuse = await payMine(resident, inv, { amountMinor: 1 }, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect([again.status, again.body.paymentId]).toEqual([201, first.body.paymentId]);
    expect([reuse.status, reuse.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    for (const body of [{ amountMinor: 0 }, { amountMinor: 1.5 }, { x: 1 }, { amountMinor: 5 }]) {
      const r = await payMine(resident, inv, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expectDocumented('payMyInvoice', r, 'validation');
    }
    for (const token of [a.frontDesk.accessToken, a.auditor.accessToken]) {
      const r = await payMine(token, inv);
      expect(r.status).toBe(403);
      expectDocumented('payMyInvoice', r, 'staff');
    }
    const otherConsumer = await freshToken(h, b.consumer);
    const tb = await payMine(otherConsumer, inv);
    expect(tb.status).toBe(404);
    expectDocumented('payMyInvoice', tb, 'other tenant');
    const vb = await verifyMine(otherConsumer, first.body.paymentId, { gatewayPaymentId: 'pay_SYNTH00000099' });
    expect(vb.status).toBe(404);
    expectDocumented('verifyMyOnlinePayment', vb, 'other tenant');
    const paid = await gateway.checkout(first.body.checkout.orderId);
    const vk = newKey(h);
    const v1 = await verifyMine(resident, first.body.paymentId, { gatewayPaymentId: paid.payment.paymentId }, vk);
    const v2 = await verifyMine(resident, first.body.paymentId, { gatewayPaymentId: paid.payment.paymentId }, vk);
    const v3 = await verifyMine(
      resident,
      first.body.paymentId,
      { gatewayPaymentId: paid.payment.paymentId, signature: paid.signature },
      vk,
    );
    expect([v1.status, v1.body.state, v2.status, v3.status, v3.body.error?.code]).toEqual([
      200,
      'success',
      200,
      422,
      'IDEMPOTENCY_KEY_REUSED',
    ]);
    for (const r of [v1, v2, v3]) expectDocumented('verifyMyOnlinePayment', r, 'verify mine');
  });
});

describe('F10 PAY-08 / BR-ACC-01 orders over HTTP', () => {
  it('PAY-08: a collecting entity without a credential is 422 GATEWAY_NOT_CONFIGURED; nothing is created at the gateway', async () => {
    const inv = await freshInvoice('G-1', P3);
    const calls = gateway.calls.length;
    const r = await order(admin, { invoiceIds: [inv] }, newKey(h), P3);
    expect([r.status, r.body.error.code]).toEqual([422, 'GATEWAY_NOT_CONFIGURED']);
    expectDocumented('createOnlinePaymentOrder', r, 'not configured');
    expect(gateway.calls.slice(calls)).toEqual([]);
  });

  it('BR-ACC-01: an invoice of the same tenant’s other property named under this one is 404 with a denial row', async () => {
    const inv = await freshInvoice('G-1', P3);
    const r = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    expect(r.status).toBe(404);
    expectDocumented('createOnlinePaymentOrder', r, 'other property');
    expect(Number((await denialRows(h, inv))[0]!.n)).toBeGreaterThanOrEqual(1);
  });
});

describe('OQ-142 a suspended tenant’s capture still reaches the ledger', () => {
  it('OQ-142 / OQ-143: the capture of an order opened before the tenant was suspended is posted (no tenant-status filter)', async () => {
    const inv = await freshInvoice('F-2');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const paid = await gateway.checkout(o.body.checkout.orderId);
    const [t] = await sql<{ status: string }>(h, `SELECT status FROM tenancy.tenant WHERE id = $1`, [a.tenantId]);
    await sql(h, `UPDATE tenancy.tenant SET status = 'suspended' WHERE id = $1`, [a.tenantId]);
    try {
      const r = await hook(own(), gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET));
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(await paymentState(o.body.paymentId)).toBe('success');
      const [inv1] = await sql<{ status: string }>(h, `SELECT status FROM receivables.invoice WHERE id = $1`, [inv]);
      expect(inv1!.status).toBe('paid');
    } finally {
      await sql(h, `UPDATE tenancy.tenant SET status = $2 WHERE id = $1`, [a.tenantId, t!.status]);
    }
  });
});

describe('NFR-07 / OQ-143 rate limits over HTTP', () => {
  it('NFR-07: the per-user order limit answers 429 RATE_LIMITED, documented', async () => {
    const token = a.pm.accessToken;
    let last = await order(token, { invoiceIds: [h.ids.next()] });
    for (let i = 0; i < 60 && last.status !== 429; i++) last = await order(token, { invoiceIds: [h.ids.next()] });
    expect([last.status, last.body.error.code]).toEqual([429, 'RATE_LIMITED']);
    expectDocumented('createOnlinePaymentOrder', last, 'limit');
  });

  it('NFR-07 / OQ-143: unknown deliveries from one source over its limit are 429 RATE_LIMITED, documented', async () => {
    const d = { rawBody: new TextEncoder().encode('{"event":"x"}'), signature: '0'.repeat(64), eventId: null };
    let last = await hook({ tenantId: a.tenantId, credentialId: h.ids.next() }, d);
    for (let i = 0; i < 60 && last.status !== 429; i++)
      last = await hook({ tenantId: a.tenantId, credentialId: h.ids.next() }, d);
    expect([last.status, last.body.error.code]).toEqual([429, 'RATE_LIMITED']);
    expectDocumented('receiveRazorpayWebhook', last, 'source limit');
  });
});
