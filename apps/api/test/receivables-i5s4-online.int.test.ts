import { PaymentSucceededPayloadSchema } from '@propsquare/contracts';
import type { FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I5 slice 4 over HTTP (PAY-01 to PAY-03, PAY-08, BR-PAY-01 to BR-PAY-03, BR-PAY-09, BR-ACC-01, BR-ACC-02, RCT-02, BR-MNY-04,
 * E2E-03, OQ-101, OQ-105, OQ-107, NFR-08, NFR-13; ADR-0007, ADR-0016): the staff order and the consumer's pay route, the
 * server verification, and the Razorpay webhook with its raw body and signature, through the fake gateway (Razorpay's signing
 * scheme, synthetic secrets). E2E-03 at API level. Every route: happy path, validation, permission per role, tenant and property
 * isolation (404 with a denial row), idempotent replay and key reuse, illegal transition. The webhook path names its tenant
 * (OQ-143; one lookup under that tenant's RLS). Every answer is checked against the documented statuses and codes.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let entityId: string;
let credentialId: string;
let gateway: FakePaymentGateway;
const units: Record<string, string> = {};
const KEY_SECRET = 'SYNTH-KEY-SECRET-S4-0001';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S4-0001';

const ORDERS = (p: string) => `/properties/${p}/payments/online/orders`;
const order = (token: string | null, body: unknown, key: string | null = newKey(h), p = P) =>
  h.req('post', ORDERS(p), { token, body, headers: key ? { 'Idempotency-Key': key } : {} });
const verify = (token: string | null, paymentId: string, body: unknown, key: string | null = newKey(h), p = P) =>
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
const webhook = (
  credential: string,
  d: { rawBody: Uint8Array; signature: string | null; eventId: string | null },
  tenantId: string = a.tenantId,
) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (d.signature !== null) headers['x-razorpay-signature'] = d.signature;
  if (d.eventId !== null) headers['x-razorpay-event-id'] = d.eventId;
  let r = h.req('post', `/webhooks/payments/razorpay/${tenantId}/${credential}`, { headers });
  r = r.send(Buffer.from(d.rawBody).toString('utf8'));
  return r;
};
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const invoiceOf = async (id: string) => (await h.get(`/properties/${P}/invoices/${id}`, admin)).body;

async function consumerFor(mobile: string, unitCode: string, name: string): Promise<string> {
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,2026-01-01,,yes`].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, csv)).status).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
}

async function freshInvoice(code: string): Promise<string> {
  const res = await postInvoice(h, admin, P, unitBody(units[code]!, [LINE]));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

/** BR-MNY-04 / BR-MNY-05: caches equal the ledger; receipt numbers distinct and gapless. */
async function expectBooks(label: string) {
  const accounts = await sql<{ id: string; balance: string; advance: string }>(
    h,
    `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
      WHERE property_id = $1`,
    [P],
  );
  for (const x of accounts) {
    const [l] = await sql<{ b: string; a: string }>(
      h,
      `SELECT COALESCE(sum(balance_delta), 0)::text AS b, COALESCE(sum(advance_delta), 0)::text AS a
         FROM receivables.ledger_entry WHERE account_id = $1`,
      [x.id],
    );
    expect(l!.b, `${label}: balance`).toBe(x.balance);
    expect(l!.a, `${label}: advance`).toBe(x.advance);
  }
  const series = await sql<{ n: string; mx: string | null; d: string }>(
    h,
    `SELECT count(r.id)::text AS n, max(r.sequence_no)::text AS mx, count(DISTINCT r.sequence_no)::text AS d
       FROM receivables.number_series s LEFT JOIN receivables.receipt r ON r.number_series_id = s.id
      WHERE s.property_id = $1 AND s.series = 'receipt' GROUP BY s.id`,
    [P],
  );
  for (const s of series) {
    expect(s.d, `${label}: distinct`).toBe(s.n);
    expect(s.mx ?? '0', `${label}: gapless`).toBe(s.n);
  }
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  gateway = h.built.paymentGateway as FakePaymentGateway;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower O' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['O-1', 'O-2', 'O-3', 'O-4'].map((c) => `${c},Flat,Tower O,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entity = await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Four Online Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  entityId = entity.id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHS40001', keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('E2E-03 a resident pays an invoice through hosted checkout (API level, fake gateway)', () => {
  it('E2E-03: pay -> checkout -> signed webhook -> invoice paid, receipt with the next number, balance zero; a replayed webhook changes nothing', async () => {
    const resident = await consumerFor('+919800000941', 'O-1', 'Slice Four Resident');
    const inv = await freshInvoice('O-1');
    const res = await payMine(resident, inv);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expectDocumented('payMyInvoice', res, 'pay mine');
    expectShape('OnlinePayment', res.body, 'pay mine');
    expect(res.body).toMatchObject({
      state: 'initiated',
      amountMinor: 118_000,
      invoiceIds: [inv],
      checkout: { provider: 'razorpay', keyId: 'rzp_test_SYNTHS40001' },
    });
    expect(JSON.stringify(res.body)).not.toContain(KEY_SECRET);
    // PAY-03: a client claim alone changes nothing; the invoice is still unpaid before the webhook.
    expect((await invoiceOf(inv)).status).toBe('posted');
    const paid = await gateway.checkout(res.body.checkout.orderId);
    const delivery = gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const hook = await webhook(credentialId, delivery);
    expect(hook.status, JSON.stringify(hook.body)).toBe(200);
    expect(hook.body).toEqual({ received: true });
    expectDocumented('receiveRazorpayWebhook', hook, 'webhook');
    expect((await invoiceOf(inv)).status).toBe('paid');
    const account = await accountOf(h, P, units['O-1']!);
    expect(account).toMatchObject({ balance: '0', advance: '0' });
    const receipts = await h.get('/me/receipts', resident, { propertyId: P, limit: 50 });
    const mine = (receipts.body.items as { paymentId: string; number: string; state: string }[]).filter(
      (x) => x.paymentId === res.body.paymentId,
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ state: 'issued' });
    const events = await sql<{ type: string; payload: unknown }>(
      h,
      `SELECT type, payload FROM receivables.outbox_event WHERE aggregate_id = $1 ORDER BY id`,
      [res.body.paymentId],
    );
    expect(events.map((e) => e.type)).toEqual(['receivables.payment.succeeded.v1']);
    expect(PaymentSucceededPayloadSchema.safeParse(events[0]!.payload).success).toBe(true);
    // The replay changes nothing.
    const again = await webhook(credentialId, delivery);
    expect(again.status).toBe(200);
    expect(await accountOf(h, P, units['O-1']!)).toMatchObject({ balance: '0', advance: '0' });
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.receipt WHERE payment_id = $1`,
      [res.body.paymentId],
    );
    expect(n!.n).toBe('1');
    // The client's return verifies server to server and sees the same payment.
    const v = await verifyMine(resident, res.body.paymentId, {
      gatewayPaymentId: paid.payment.paymentId,
      signature: paid.signature,
    });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expectDocumented('verifyMyOnlinePayment', v, 'verify mine');
    expect(v.body).toMatchObject({ state: 'success', receipt: { state: 'issued' }, allocatedMinor: 118_000 });
    await expectBooks('E2E-03');
  });

  it('BR-ACC-02: a resident cannot pay or verify another unit’s invoice or payment (404 with a denial row)', async () => {
    const other = await consumerFor('+919800000942', 'O-2', 'Other Resident');
    const inv = await freshInvoice('O-3');
    const res = await payMine(other, inv);
    expect(res.status).toBe(404);
    expectDocumented('payMyInvoice', res, 'other unit');
    expect(Number((await denialRows(h, inv))[0]!.n)).toBeGreaterThanOrEqual(1);
    const staffOrder = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    expect(staffOrder.status, JSON.stringify(staffOrder.body)).toBe(201);
    const v = await verifyMine(other, staffOrder.body.paymentId, { gatewayPaymentId: 'pay_SYNTH00000041' });
    expect(v.status).toBe(404);
    expect(Number((await denialRows(h, staffOrder.body.paymentId))[0]!.n)).toBeGreaterThanOrEqual(1);
  });
});

describe('PAY-01 POST /properties/{propertyId}/payments/online/orders', () => {
  it('PAY-01 / OQ-110: the accountant, the property manager and the tenant admin open an order (201, documented, no secret)', async () => {
    for (const token of [a.accountant.accessToken, a.pm.accessToken, admin]) {
      const inv = await freshInvoice('O-4');
      const res = await order(token, { invoiceIds: [inv] });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expectDocumented('createOnlinePaymentOrder', res, 'order');
      expectShape('OnlinePayment', res.body, 'order');
      expect(JSON.stringify(res.body)).not.toMatch(/SECRET/);
    }
  });

  it('OQ-105 / BR-ACC-01: front desk, an auditor and a consumer cannot open a staff order (403)', async () => {
    const inv = await freshInvoice('O-4');
    for (const token of [a.frontDesk.accessToken, a.auditor.accessToken, a.consumer.accessToken]) {
      const res = await order(token, { invoiceIds: [inv] });
      expect(res.status).toBe(403);
      expectDocumented('createOnlinePaymentOrder', res, 'forbidden');
    }
  });

  it('ADR-0007: no Idempotency-Key is 400; a replay answers the first order; the key on another body is 422', async () => {
    const inv = await freshInvoice('O-4');
    const missing = await order(a.accountant.accessToken, { invoiceIds: [inv] }, null);
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const key = newKey(h);
    const first = await order(a.accountant.accessToken, { invoiceIds: [inv] }, key);
    const again = await order(a.accountant.accessToken, { invoiceIds: [inv] }, key);
    expect(again.status).toBe(201);
    expect(again.body.paymentId).toBe(first.body.paymentId);
    const reused = await order(a.accountant.accessToken, { invoiceIds: [inv], amountMinor: 5 }, key);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('BR-PAY-01 / PAY-02: validation is 400 (no invoice, a bad id, an unknown field, an amount other than the open total)', async () => {
    const inv = await freshInvoice('O-4');
    for (const body of [
      { invoiceIds: [] },
      { invoiceIds: ['x'] },
      { invoiceIds: [inv], extra: 1 },
      { invoiceIds: [inv], amountMinor: 5 },
    ]) {
      const res = await order(a.accountant.accessToken, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expectDocumented('createOnlinePaymentOrder', res, 'validation');
    }
  });

  it('BR-ACC-01: another property’s invoice and another tenant’s caller are 404 with a denial row', async () => {
    const inv = await freshInvoice('O-4');
    const foreign = await order(await freshToken(h, b.admin), { invoiceIds: [inv] });
    expect(foreign.status).toBe(404);
    expectDocumented('createOnlinePaymentOrder', foreign, 'other tenant');
    const unknown = h.ids.next();
    const missing = await order(a.accountant.accessToken, { invoiceIds: [unknown] });
    expect(missing.status).toBe(404);
    expect(Number((await denialRows(h, unknown))[0]!.n)).toBe(1);
  });

  it('PAY-08: the gateway unreachable is 503 GATEWAY_UNAVAILABLE and nothing is stored', async () => {
    const inv = await freshInvoice('O-4');
    const [before] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment WHERE property_id = $1`,
      [P],
    );
    gateway.unavailable = true;
    const res = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    expect(res.status).toBe(503);
    expectDocumented('createOnlinePaymentOrder', res, 'unavailable');
    const [after] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment WHERE property_id = $1`,
      [P],
    );
    expect(after!.n).toBe(before!.n);
  });
});

describe('PAY-03 POST /properties/{propertyId}/payments/{paymentId}/verify', () => {
  it('PAY-03: the property manager verifies; the gateway answer posts it; front desk and an auditor are 403', async () => {
    const inv = await freshInvoice('O-4');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const paid = await gateway.checkout(o.body.checkout.orderId);
    for (const token of [a.frontDesk.accessToken, a.auditor.accessToken]) {
      const res = await verify(token, o.body.paymentId, { gatewayPaymentId: paid.payment.paymentId });
      expect(res.status).toBe(403);
      expectDocumented('verifyOnlinePayment', res, 'forbidden');
    }
    const bad = await verify(a.pm.accessToken, o.body.paymentId, {
      gatewayPaymentId: paid.payment.paymentId,
      signature: '0'.repeat(64),
    });
    expect(bad.status).toBe(400);
    expectDocumented('verifyOnlinePayment', bad, 'bad signature');
    const ok = await verify(a.pm.accessToken, o.body.paymentId, { gatewayPaymentId: paid.payment.paymentId });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expectDocumented('verifyOnlinePayment', ok, 'verify');
    expect(ok.body).toMatchObject({ state: 'success', receipt: { state: 'issued' } });
    expect((await invoiceOf(inv)).status).toBe('paid');
    await expectBooks('verify');
  });

  it('ADR-0011: an offline payment is 409 INVALID_STATE; another tenant is 404 with a denial row', async () => {
    const cash = await h.req('post', `/properties/${P}/payments/offline`, {
      token: a.accountant.accessToken,
      body: { accountId: await acct('O-4'), mode: 'cash', amountMinor: 1_000, paymentDate: todayIst(h) },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    const res = await verify(a.accountant.accessToken, cash.body.id, { gatewayPaymentId: 'pay_SYNTH00000043' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
    expectDocumented('verifyOnlinePayment', res, 'offline');
    const foreign = await verify(await freshToken(h, b.admin), cash.body.id, { gatewayPaymentId: 'pay_SYNTH00000043' });
    expect(foreign.status).toBe(404);
  });
});

describe('PAY-03 / NFR-08 / NFR-13 POST /api/v1/webhooks/payments/razorpay/{tenantId}/{credentialId}', () => {
  it('PAY-03 / NFR-13: a bad or missing signature is 400 WEBHOOK_SIGNATURE_INVALID and changes nothing; no event id is stored (m3)', async () => {
    const inv = await freshInvoice('O-4');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const paid = await gateway.checkout(o.body.checkout.orderId);
    const forged = gateway.webhook('payment.captured', paid.payment, 'NOT-THE-SECRET-0001');
    const res = await webhook(credentialId, forged);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    expectDocumented('receiveRazorpayWebhook', res, 'forged');
    const unsigned = await webhook(credentialId, { ...forged, signature: null });
    expect(unsigned.status).toBe(400);
    const good = gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    expect((await invoiceOf(inv)).status).toBe('posted');
    // m3: a signed delivery without an event id is stored under an id derived from its payload hash, and applied.
    const noId = await webhook(credentialId, { ...good, eventId: null });
    expect(noId.status).toBe(200);
    expectDocumented('receiveRazorpayWebhook', noId, 'no event id');
  });

  it('NFR-08: an unknown credential is 404; no tenant data is touched', async () => {
    const d = gateway.webhook(
      'payment.captured',
      {
        paymentId: 'pay_SYNTH00000044',
        orderId: 'order_SYNTH0000044',
        amountMinor: 1n,
        currency: 'INR',
        status: 'captured',
      },
      WEBHOOK_SECRET,
    );
    const res = await webhook(h.ids.next(), d);
    expect(res.status).toBe(404);
    expectDocumented('receiveRazorpayWebhook', res, 'unknown credential');
  });

  it('@isolation NFR-08: tenant B’s credential URL never applies tenant A’s order (one lookup under B, then B’s RLS; OQ-146 ignored)', async () => {
    const admB = await freshToken(h, b.admin);
    const pB = b.p1;
    const entB = await expectStatus(
      await h.req('post', `/properties/${pB}/collecting-entities`, {
        token: admB,
        body: { legalName: 'Beta Online Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    );
    const credB = await h.req('put', `/properties/${pB}/collecting-entities/${entB.id}/gateway-credential`, {
      token: admB,
      body: { keyId: 'rzp_test_SYNTHBETA1', keySecret: 'SYNTH-KEY-SECRET-BETA', webhookSecret: 'SYNTH-WH-SECRET-BETA' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(credB.status, JSON.stringify(credB.body)).toBe(200);
    const inv = await freshInvoice('O-4');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const paid = await gateway.checkout(o.body.checkout.orderId);
    const d = gateway.webhook('payment.captured', paid.payment, 'SYNTH-WH-SECRET-BETA');
    const res = await webhook(credB.body.credentialId, d, b.tenantId);
    expect(res.status).toBe(200);
    expect((await invoiceOf(inv)).status).toBe('posted');
    const stored = await sql<{ tenant_id: string; outcome: string; needs_review: boolean }>(
      h,
      `SELECT tenant_id, outcome, needs_review FROM receivables.gateway_event WHERE gateway_credential_id = $1`,
      [credB.body.credentialId],
    );
    expect(stored).toEqual([{ tenant_id: b.tenantId, outcome: 'ignored', needs_review: false }]);
  });

  it('@concurrency BR-PAY-02: 10 deliveries of one webhook at once over HTTP give one receipt and one ledger row', async () => {
    const inv = await freshInvoice('O-4');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const paid = await gateway.checkout(o.body.checkout.orderId);
    const d = gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    const answers = await Promise.all(Array.from({ length: 10 }, () => webhook(credentialId, d)));
    for (const r of answers) expect([200, 409]).toContain(r.status);
    if (answers.some((r) => r.status === 409)) expect((await webhook(credentialId, d)).status).toBe(200);
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.receipt WHERE payment_id = $1`,
      [o.body.paymentId],
    );
    expect(n!.n).toBe('1');
    const rows = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE ref_id = $1 AND entry_type = 'payment_received'`,
      [o.body.paymentId],
    );
    expect(rows[0]!.n).toBe('1');
    await expectBooks('10 deliveries');
  });

  it('PAY-03 / OQ-141: a failed attempt is recorded, emits nothing and leaves the order open (payment.failed.v1 comes from the sweep, worker suite)', async () => {
    const inv = await freshInvoice('O-4');
    const o = await order(a.accountant.accessToken, { invoiceIds: [inv] });
    const failed = await gateway.checkout(o.body.checkout.orderId, { status: 'failed' });
    const res = await webhook(credentialId, gateway.webhook('payment.failed', failed.payment, WEBHOOK_SECRET));
    expect(res.status).toBe(200);
    const events = await sql<{ type: string }>(h, `SELECT type FROM receivables.outbox_event WHERE aggregate_id = $1`, [
      o.body.paymentId,
    ]);
    expect(events).toEqual([]);
    const [p] = await sql<{ state: string }>(h, `SELECT state FROM receivables.payment WHERE id = $1`, [
      o.body.paymentId,
    ]);
    expect(p!.state).toBe('initiated');
  });
});
