import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I5 slice 8 over HTTP (PAY-01, PAY-03, PAY-04, PAY-06, BR-PAY-04, BR-PAY-09, BR-ACC-01, BR-ACC-02, API-04, OQ-101; I5.md Web and
 * the slice 4 record): what the web needs from the API. The allocation preview (the server's oldest-due allocation of an amount
 * before it is recorded, nothing written), the gateway ids on the staff payment detail (never a list or /me), and the local
 * hosted checkout step the fake gateway serves outside /api/v1 in local and test runs only (pay or fail, a correctly signed
 * webhook delivered to the payment's own credential, the browser sent back to an allowed web origin). Synthetic data only.
 */
let h: Harness;
let plain: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let entityId: string;
const units: Record<string, string> = {};
const WEB = 'http://web.example.test';
const today = () => todayIst(h);
const PREVIEW = (p: string) => `/properties/${p}/payments/offline/allocation-preview`;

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

const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const invoiceOf = async (id: string) => (await h.get(`/properties/${P}/invoices/${id}`, admin)).body;
const preview = (token: string | null, query: Record<string, string | number | undefined>, p = P) =>
  h.get(PREVIEW(p), token, query);

beforeAll(async () => {
  h = await startHarness({ listen: true, fakeCheckout: { returnOrigins: [WEB] } });
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower W' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['W-1', 'W-2', 'W-3', 'W-4', 'W-5'].map((c) => `${c},Flat,Tower W,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entity = await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Eight Web Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  entityId = entity.id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHS80001', keySecret: 'SYNTH-KEY-SECRET-S8-0001', webhookSecret: 'SYNTH-WH-S8-0001' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  plain = await startHarness();
}, 900_000);

afterAll(async () => {
  await h?.close();
  await plain?.close();
});

describe('PAY-06 GET /properties/{propertyId}/payments/offline/allocation-preview', () => {
  it('PAY-06 / BR-PAY-04: the server allocates the amount oldest due first over the open invoices and names the remainder as advance; nothing is written', async () => {
    const first = await freshInvoice('W-1');
    const second = await freshInvoice('W-1');
    const account = await acct('W-1');
    const before = await sql<{ n: string }>(
      h,
      `SELECT (SELECT count(*) FROM receivables.payment WHERE property_id = $1)
            + (SELECT count(*) FROM receivables.ledger_entry WHERE property_id = $1) AS n`,
      [P],
    );
    const res = await preview(a.accountant.accessToken, { accountId: account, amountMinor: 118_000 + 70_000 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented('previewOfflineAllocation', res, 'preview');
    expectShape('OfflineAllocationPreview', res.body, 'preview');
    expect(res.body).toMatchObject({
      accountId: account,
      amountMinor: 188_000,
      currency: 'INR',
      allocatedMinor: 188_000,
      advanceMinor: 0,
    });
    expect(
      (res.body.invoices as { invoiceId: string; openMinor: number; amountMinor: number }[]).map((i) => [
        i.invoiceId,
        i.openMinor,
        i.amountMinor,
      ]),
    ).toEqual([
      [first, 118_000, 118_000],
      [second, 118_000, 70_000],
    ]);
    const over = await preview(a.accountant.accessToken, { accountId: account, amountMinor: 236_000 + 50_000 });
    expect(over.body).toMatchObject({ allocatedMinor: 236_000, advanceMinor: 50_000 });
    const after = await sql<{ n: string }>(
      h,
      `SELECT (SELECT count(*) FROM receivables.payment WHERE property_id = $1)
            + (SELECT count(*) FROM receivables.ledger_entry WHERE property_id = $1) AS n`,
      [P],
    );
    expect(after).toEqual(before);
    expect((await invoiceOf(first)).status).toBe('posted');
  });

  it('PAY-06: an account with no open invoice previews the whole amount as advance', async () => {
    await freshInvoice('W-2');
    const account = await acct('W-2');
    const paid = await h.req('post', `/properties/${P}/payments/offline`, {
      token: a.accountant.accessToken,
      body: { accountId: account, mode: 'upi', amountMinor: 118_000, paymentDate: today(), reference: 'UPI-S8-0001' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const res = await preview(a.accountant.accessToken, { accountId: account, amountMinor: 50_000 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ invoices: [], allocatedMinor: 0, advanceMinor: 50_000 });
  });

  it('PAY-06 / OQ-105: the recording roles preview (front desk included); the auditor and the consumer are 403', async () => {
    await freshInvoice('W-3');
    const account = await acct('W-3');
    for (const token of [admin, a.pm.accessToken, a.accountant.accessToken, a.frontDesk.accessToken]) {
      const res = await preview(token, { accountId: account, amountMinor: 1000 });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    for (const token of [a.auditor.accessToken, a.consumer.accessToken]) {
      const res = await preview(token, { accountId: account, amountMinor: 1000 });
      expect(res.status).toBe(403);
      expectDocumented('previewOfflineAllocation', res, 'forbidden');
    }
  });

  it('PAY-06: a missing or malformed account or amount is 400 VALIDATION_FAILED', async () => {
    const account = await acct('W-3');
    for (const q of [
      { amountMinor: 100 },
      { accountId: account },
      { accountId: account, amountMinor: 0 },
      { accountId: account, amountMinor: '1.5' },
      { accountId: 'not-a-uuid', amountMinor: 100 },
    ]) {
      const res = await preview(a.accountant.accessToken, q);
      expect(res.status, JSON.stringify(q)).toBe(400);
      expectDocumented('previewOfflineAllocation', res, 'validation');
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('@isolation BR-ACC-01: another tenant, another property and an unknown account are 404 with one denial row per attempt', async () => {
    // Self-contained: the isolation run (-t @isolation) skips the tests that would have made this account.
    await freshInvoice('W-3');
    const account = await acct('W-3');
    const before = Number((await denialRows(h, account))[0]!.n);
    expect((await preview(await freshToken(h, b.admin), { accountId: account, amountMinor: 100 })).status).toBe(404);
    expect((await preview(admin, { accountId: account, amountMinor: 100 }, a.p2)).status).toBe(404);
    expect(Number((await denialRows(h, account))[0]!.n) - before).toBe(2);
    const unknown = await preview(admin, { accountId: h.ids.next(), amountMinor: 100 });
    expect(unknown.status).toBe(404);
    expectDocumented('previewOfflineAllocation', unknown, 'unknown');
  });
});

describe('PAY-03 / BR-PAY-09 the gateway ids on the staff payment detail', () => {
  it('PAY-03: the staff detail of an online payment names its gateway order (and payment once captured); an offline payment has none; the list and /me never carry them', async () => {
    const resident = await consumerFor('+919800000981', 'W-4', 'Slice Eight Resident');
    const inv = await freshInvoice('W-4');
    const order = await h.req('post', `/me/invoices/${inv}/pay`, {
      token: resident,
      body: {},
      query: { propertyId: P },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    const paymentId = order.body.paymentId as string;
    const detail = await h.get(`/properties/${P}/payments/${paymentId}`, a.accountant.accessToken);
    expect(detail.status).toBe(200);
    expectDocumented('getPayment', detail, 'online detail');
    expectShape('PaymentDetail', detail.body, 'online detail');
    expect(detail.body.gateway).toEqual({
      orderId: order.body.checkout.orderId,
      paymentId: null,
      captureReview: null,
    });
    expect(JSON.stringify(detail.body)).not.toMatch(/SECRET|SYNTH-WH/);
    const list = await h.get(`/properties/${P}/payments`, a.accountant.accessToken, { mode: 'online', limit: 50 });
    const listed = (list.body.items as Record<string, unknown>[]).find((x) => x.id === paymentId)!;
    expect(listed).toBeDefined();
    expect(Object.keys(listed)).not.toContain('gateway');
    const mine = await h.get('/me/payments', resident, { propertyId: P, limit: 50 });
    expect(JSON.stringify(mine.body)).not.toContain(order.body.checkout.orderId);

    await freshInvoice('W-5');
    const cash = await h.req('post', `/properties/${P}/payments/offline`, {
      token: a.accountant.accessToken,
      body: { accountId: await acct('W-5'), mode: 'cash', amountMinor: 1000, paymentDate: today() },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    const offline = await h.get(`/properties/${P}/payments/${cash.body.id as string}`, a.accountant.accessToken);
    expect(offline.body.gateway).toBeNull();
  });
});

describe('PAY-01 / PAY-03 / OQ-101 the local hosted checkout step of the fake gateway', () => {
  async function openOrder(code: string, resident: string) {
    const inv = await freshInvoice(code);
    const res = await h.req('post', `/me/invoices/${inv}/pay`, {
      token: resident,
      body: {},
      query: { propertyId: P },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return { inv, paymentId: res.body.paymentId as string, orderId: res.body.checkout.orderId as string };
  }
  const page = (orderId: string, query: Record<string, string>) =>
    request(h.server).get(`/dev/fake-checkout/${orderId}`).query(query);
  const submit = (orderId: string, outcome: 'pay' | 'fail', form: Record<string, string>) =>
    request(h.server).post(`/dev/fake-checkout/${orderId}/${outcome}`).type('form').send(form);

  it('PAY-01: the checkout page names the amount and offers pay and fail; a return outside the allowed web origins, an unknown order or a bad tenant is refused', async () => {
    const resident = await consumerFor('+919800000982', 'W-1', 'Slice Eight Payer');
    const { orderId, paymentId } = await openOrder('W-1', resident);
    const ret = `${WEB}/app/my-billing/payments/${paymentId}/return`;
    const ok = await page(orderId, { tenantId: a.tenantId, return: ret });
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toMatch(/^text\/html/);
    expect(ok.text).toContain('<html lang="en">');
    expect(ok.text).toMatch(/<button[^>]*>Pay/);
    expect(ok.text).toMatch(/<button[^>]*>Fail/);
    expect(ok.text).toContain('₹1,180.00');
    expect(ok.text).not.toMatch(/SECRET|SYNTH-WH/);
    expect((await page(orderId, { tenantId: a.tenantId, return: 'https://evil.example.test/x' })).status).toBe(400);
    expect((await page(orderId, { tenantId: a.tenantId, return: `${WEB}.evil.test/x` })).status).toBe(400);
    expect((await page('order_UNKNOWN000001', { tenantId: a.tenantId, return: ret })).status).toBe(404);
    // I5 slice 8 fix (contract-tester D2): the tenant is the order credential's; a tenant in the query is ignored.
    expect((await page(orderId, { tenantId: 'not-a-uuid', return: ret })).status).toBe(200);
  });

  it('PAY-03 / BR-PAY-02: pay delivers a correctly signed webhook for the order (the invoice is paid), sends the browser back with the gateway payment id and checkout signature in the fragment, and the verify route accepts them', async () => {
    const resident = await consumerFor('+919800000983', 'W-2', 'Slice Eight Second');
    const { inv, paymentId, orderId } = await openOrder('W-2', resident);
    const ret = `${WEB}/app/my-billing/payments/${paymentId}/return`;
    const res = await submit(orderId, 'pay', { tenantId: a.tenantId, return: ret });
    expect(res.status).toBe(303);
    const location = new URL(res.headers.location as string);
    expect(`${location.origin}${location.pathname}`).toBe(ret);
    expect(location.search).toBe('');
    const fragment = new URLSearchParams(location.hash.slice(1));
    expect(fragment.get('status')).toBe('captured');
    expect(fragment.get('gateway_payment_id')).toMatch(/^pay_[A-Z0-9]{6,}$/);
    expect(fragment.get('signature')).toMatch(/^[0-9a-f]{64}$/);
    expect((await invoiceOf(inv)).status).toBe('paid');
    const events = await sql<{ outcome: string; signature_valid: boolean }>(
      h,
      `SELECT outcome, signature_valid FROM receivables.gateway_event WHERE tenant_id = $1 ORDER BY received_at DESC LIMIT 1`,
      [a.tenantId],
    );
    expect(events[0]?.signature_valid).toBe(true);
    const v = await h.req('post', `/me/payments/${paymentId}/verify`, {
      token: resident,
      body: { gatewayPaymentId: fragment.get('gateway_payment_id'), signature: fragment.get('signature') },
      query: { propertyId: P },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body).toMatchObject({ state: 'success', receipt: { state: 'issued' } });
    // The delivery is kept by the step, so a replay of the same bytes can be made (and changes nothing).
    const sent = h.fakeCheckout!.deliveries.filter((d) => d.orderId === orderId);
    expect(sent).toHaveLength(1);
    const replay = await h
      .req('post', `/webhooks/payments/razorpay/${sent[0]!.tenantId}/${sent[0]!.credentialId}`, {
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': sent[0]!.signature,
          'x-razorpay-event-id': sent[0]!.eventId,
        },
      })
      .send(Buffer.from(sent[0]!.rawBody).toString('utf8'));
    expect(replay.status).toBe(200);
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.receipt WHERE payment_id = $1`,
      [paymentId],
    );
    expect(n!.n).toBe('1');
  });

  it('PAY-03: fail records a failed attempt (signed), the order stays payable and the invoice unpaid; the browser comes back with status failed', async () => {
    const resident = await consumerFor('+919800000984', 'W-3', 'Slice Eight Third');
    const { inv, paymentId, orderId } = await openOrder('W-3', resident);
    const ret = `${WEB}/app/my-billing/payments/${paymentId}/return`;
    const res = await submit(orderId, 'fail', { tenantId: a.tenantId, return: ret });
    expect(res.status).toBe(303);
    const fragment = new URLSearchParams(new URL(res.headers.location as string).hash.slice(1));
    expect(fragment.get('status')).toBe('failed');
    expect((await invoiceOf(inv)).status).toBe('posted');
    const detail = await h.get(`/properties/${P}/payments/${paymentId}`, a.accountant.accessToken);
    expect(detail.body.state).toBe('initiated');
    expect((await submit(orderId, 'pay', { tenantId: a.tenantId, return: 'https://evil.example.test/' })).status).toBe(
      400,
    );
  });

  it('OQ-101: without the local checkout option nothing is served at /dev/fake-checkout, and nothing of it is under /api/v1', async () => {
    expect((await request(plain.server).get('/dev/fake-checkout/order_SYNTH0000001')).status).toBe(404);
    expect((await request(plain.server).post('/dev/fake-checkout/order_SYNTH0000001/pay')).status).toBe(404);
    expect((await request(h.server).get('/api/v1/dev/fake-checkout/order_SYNTH0000001')).status).toBe(404);
  });
});
