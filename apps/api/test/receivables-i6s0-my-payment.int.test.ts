import request from 'supertest';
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
 * I6 slice 0 over HTTP (OQ-183, PAY-01, BR-ACC-01, BR-ACC-02, API-08, NFR-08): `GET /me/payments/{paymentId}`, the consumer's one
 * payment for the checkout return page. Happy path in the `/me/payments` list's shape, `fields` and `include`, validation, the
 * staff caller (404 as the list shows them nothing), tenant, property and unit isolation with exact denial-row counts, and one
 * test per payment state the list can show (success, received, deposited, cleared, bounced, reversed), plus an online payment
 * before it posts (initiated, failed) and the offline states the list never shows (pending_confirmation, rejected: 404). Every
 * answer against the documented statuses and codes. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let resident: string;
let neighbour: string;
let cashId: string;
const units: Record<string, string> = {};
const WEB = 'http://web.example.test';
const today = () => todayIst(h);
const daysAgo = (n: number) => {
  const d = new Date(`${today()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};
const PAY = `/payments`;
const mine = (token: string | null, id: string, query: Record<string, string> = { propertyId: P }) =>
  h.get(`/me/payments/${id}`, token, query);
const keyed = (token: string, path: string, body: unknown) =>
  h.req('post', `/properties/${P}${path}`, { token, body, headers: { 'Idempotency-Key': newKey(h) } });
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const denials = async (id: string) => Number((await denialRows(h, id))[0]!.n);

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

async function cash(code: string, over: Record<string, unknown> = {}) {
  const res = await keyed(a.accountant.accessToken, `${PAY}/offline`, {
    accountId: await acct(code),
    mode: 'cash',
    amountMinor: 1_000,
    paymentDate: today(),
    ...over,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number; state: string };
}

let chequeNo = 600;
async function cheque(code: string) {
  chequeNo += 1;
  const res = await keyed(a.accountant.accessToken, `${PAY}/offline`, {
    accountId: await acct(code),
    mode: 'cheque',
    amountMinor: 1_000,
    paymentDate: today(),
    bankName: 'Synthetic Test Bank',
    chequeNumber: `000${chequeNo}`,
    chequeDate: today(),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number; state: string };
}
async function chequeTo(p: { id: string; version: number }, status: string, extra: Record<string, unknown> = {}) {
  const res = await keyed(a.accountant.accessToken, `${PAY}/${p.id}/cheque-status`, {
    version: p.version,
    status,
    date: today(),
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { id: string; version: number; state: string };
}

/** The consumer's read of a payment answers 200, documented, in the list's shape and equal to the list's item. */
async function expectMine(id: string, state: string) {
  const res = await mine(resident, id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expectDocumented('getMyPayment', res, state);
  expectShape('ConsumerPayment', res.body, state);
  expect(res.body.state).toBe(state);
  const list = await h.get('/me/payments', resident, { propertyId: P, limit: 100 });
  const listed = (list.body.items as Record<string, unknown>[]).find((x) => x.id === id);
  if (listed) expect(res.body, `${state}: as the list shows it`).toEqual(listed);
  expect(JSON.stringify(res.body)).not.toMatch(
    /order_|pay_[A-Z0-9]|recordedBy|approvals|cashLimit|gateway|Synthetic Test Bank/,
  );
  return res.body as Record<string, unknown>;
}

beforeAll(async () => {
  h = await startHarness({ listen: true, fakeCheckout: { returnOrigins: [WEB] } });
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower M' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['M-1', 'M-2', 'M-3'].map((c) => `${c},Flat,Tower M,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entity = await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Zero Payments Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entity.id as string}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHI6S0001', keySecret: 'SYNTH-KEY-SECRET-I6S0-01', webhookSecret: 'SYNTH-WH-I6S0-01' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  for (const code of ['M-1', 'M-2']) await freshInvoice(code);
  resident = await consumerFor('+919800000961', 'M-1', 'Slice Zero Resident');
  neighbour = await consumerFor('+919800000962', 'M-2', 'Slice Zero Neighbour');
  cashId = (await cash('M-1', { amountMinor: 50_000 })).id;
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('OQ-183 GET /me/payments/{paymentId}: happy path, fields and include', () => {
  it('OQ-183 / BR-ACC-02: the resident reads a posted cash payment of their unit, in the list’s shape, with no denial row', async () => {
    const before = await denials(cashId);
    const body = await expectMine(cashId, 'success');
    expect(body).toMatchObject({
      id: cashId,
      propertyId: P,
      accountId: await acct('M-1'),
      mode: 'cash',
      amountMinor: 50_000,
      currency: 'INR',
      receipt: { state: 'issued' },
    });
    expect(await denials(cashId)).toBe(before);
  });

  it('API-08: fields keeps the id and the named fields; include is accepted; without propertyId the active property is used', async () => {
    const some = await mine(resident, cashId, { propertyId: P, fields: 'state,amountMinor' });
    expect(some.status, JSON.stringify(some.body)).toBe(200);
    expect(Object.keys(some.body).sort()).toEqual(['amountMinor', 'id', 'state']);
    const included = await mine(resident, cashId, { propertyId: P, include: 'receipt,allocations' });
    expect(included.status).toBe(200);
    expect(included.body.receipt).toMatchObject({ state: 'issued' });
    const implicit = await mine(resident, cashId, {});
    expect(implicit.status, JSON.stringify(implicit.body)).toBe(200);
    expect(implicit.body.id).toBe(cashId);
  });
});

describe('OQ-183 validation and permission', () => {
  it('BR-ACC-01: a payment id that is not a UUID, a document number, or an unknown query key is 400 VALIDATION_FAILED', async () => {
    for (const [id, query] of [
      ['not-a-uuid', { propertyId: P }],
      ['000001', { propertyId: P }],
      [cashId, { propertyId: P, number: 'RCT/2627/000001' }],
      [cashId, { propertyId: 'not-a-uuid' }],
    ] as const) {
      const res = await mine(resident, id, query);
      expect(res.status, `${id} ${JSON.stringify(query)}`).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expectDocumented('getMyPayment', res, 'validation');
    }
  });

  it('API-02: without a token the read is 401', async () => {
    expect((await mine(null, cashId)).status).toBe(401);
  });

  it('BR-ACC-02: staff hold no own-scope payment under /me: the tenant administrator and the accountant get 404, one denial row each, as the list shows them nothing', async () => {
    const before = await denials(cashId);
    for (const token of [admin, a.accountant.accessToken]) {
      const res = await mine(token, cashId);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expectDocumented('getMyPayment', res, 'staff');
      const list = await h.get('/me/payments', token, { propertyId: P });
      expect(list.status).toBe(200);
      expect(list.body.items).toEqual([]);
    }
    expect((await denials(cashId)) - before).toBe(2);
  });
});

describe('OQ-183 / NFR-08 isolation', () => {
  it('@isolation BR-ACC-01: another unit’s resident, another tenant’s consumer, another property and an unknown id are each 404 with exactly one denial row', async () => {
    const before = await denials(cashId);
    const theirs = await mine(neighbour, cashId);
    expect(theirs.status).toBe(404);
    expectDocumented('getMyPayment', theirs, 'another unit');
    const foreign = await mine(await freshToken(h, b.consumer), cashId);
    expect(foreign.status).toBe(404);
    expectDocumented('getMyPayment', foreign, 'another tenant');
    const otherProperty = await mine(resident, cashId, { propertyId: a.p2 });
    expect(otherProperty.status).toBe(404);
    expectDocumented('getMyPayment', otherProperty, 'another property');
    expect((await denials(cashId)) - before).toBe(3);
    const unknown = h.ids.next();
    const missing = await mine(resident, unknown);
    expect(missing.status).toBe(404);
    expectDocumented('getMyPayment', missing, 'unknown');
    expect(await denials(unknown)).toBe(1);
    // The 404s are identical: nothing tells another payment from one that does not exist.
    for (const r of [theirs, foreign, otherProperty]) expect(r.body.error.code).toBe(missing.body.error.code);
    // The neighbour still reads their own payments.
    const own = await cash('M-2');
    expect((await mine(neighbour, own.id)).status).toBe(200);
  });

  it('@isolation BR-ACC-02: an offline payment the list never shows (pending_confirmation, rejected) is 404 with one denial row, even to its own resident', async () => {
    const waiting = await cash('M-1', { paymentDate: daysAgo(40) });
    expect(waiting.state).toBe('pending_confirmation');
    expect((await mine(resident, waiting.id)).status).toBe(404);
    expect(await denials(waiting.id)).toBe(1);
    const rejected = await h.post(`/properties/${P}${PAY}/${waiting.id}/reject`, admin, {
      version: waiting.version,
      reason: 'Synthetic rejection',
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.state).toBe('rejected');
    const res = await mine(resident, waiting.id);
    expect(res.status).toBe(404);
    expectDocumented('getMyPayment', res, 'rejected');
    expect(await denials(waiting.id)).toBe(2);
  });
});

describe('OQ-183 one test per state the list can show', () => {
  it('BR-PAY-05: a received cheque shows received with its provisional receipt', async () => {
    const held = await cheque('M-1');
    expect(held.state).toBe('received');
    expect((await expectMine(held.id, 'received')).receipt).toMatchObject({ state: 'provisional' });
  });

  it('PAY-05: a deposited cheque shows deposited', async () => {
    await expectMine((await chequeTo(await cheque('M-1'), 'deposited')).id, 'deposited');
  });

  it('PAY-05: a cleared cheque shows cleared with its issued receipt', async () => {
    const cleared = await chequeTo(await chequeTo(await cheque('M-1'), 'deposited'), 'cleared');
    expect((await expectMine(cleared.id, 'cleared')).receipt).toMatchObject({ state: 'issued' });
  });

  it('PAY-05: a bounced cheque shows bounced with its cancelled receipt', async () => {
    const gone = await chequeTo(await chequeTo(await cheque('M-1'), 'deposited'), 'bounced', {
      reason: 'Funds insufficient',
    });
    expect((await expectMine(gone.id, 'bounced')).receipt).toMatchObject({ state: 'cancelled' });
  });

  it('PAY-07: a reversed payment shows reversed with its cancelled receipt', async () => {
    const paid = await cash('M-1');
    const asked = await keyed(a.accountant.accessToken, `${PAY}/${paid.id}/reversal-requests`, {
      reason: 'Synthetic wrong flat',
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const q = (asked.body.reversalRequests as { id: string; state: string; version: number }[]).find(
      (r) => r.state === 'pending',
    )!;
    const done = await keyed(a.pm.accessToken, `${PAY}/${paid.id}/reversal-requests/${q.id}/approve`, {
      version: q.version,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect((await expectMine(paid.id, 'reversed')).receipt).toMatchObject({ state: 'cancelled' });
  });

  it('OQ-183 / PAY-01 / PAY-03: an online payment shows initiated after a dismissed checkout (no receipt, no gateway id), then success once the gateway captures it', async () => {
    const inv = await freshInvoice('M-1');
    const order = await h.req('post', `/me/invoices/${inv}/pay`, {
      token: resident,
      body: {},
      query: { propertyId: P },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    const paymentId = order.body.paymentId as string;
    const orderId = order.body.checkout.orderId as string;
    const initiated = await expectMine(paymentId, 'initiated');
    expect(initiated).toMatchObject({ mode: 'online', receipt: null, allocations: [] });
    expect(JSON.stringify(initiated)).not.toContain(orderId);
    expect(await denials(paymentId)).toBe(0);
    // Another resident cannot read it in any state.
    expect((await mine(neighbour, paymentId)).status).toBe(404);
    expect(await denials(paymentId)).toBe(1);
    const paid = await request(h.server)
      .post(`/dev/fake-checkout/${orderId}/pay`)
      .type('form')
      .send({ tenantId: a.tenantId, return: `${WEB}/app/my-billing/payments/${paymentId}/return` });
    expect(paid.status).toBe(303);
    const success = await expectMine(paymentId, 'success');
    expect(success.receipt).toMatchObject({ state: 'issued' });
    expect(JSON.stringify(success)).not.toContain(orderId);
  });

  it('OQ-141 / OQ-183: an online payment the sweep failed after its window shows failed (the transition is the sweep’s, proved in the worker suite; set here under the 0066 guard)', async () => {
    const inv = await freshInvoice('M-1');
    const order = await h.req('post', `/me/invoices/${inv}/pay`, {
      token: resident,
      body: {},
      query: { propertyId: P },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    const paymentId = order.body.paymentId as string;
    await sql(
      h,
      `UPDATE receivables.payment SET state = 'failed', version = version + 1, updated_at = now() WHERE id = $1 AND state = 'initiated'`,
      [paymentId],
    );
    expect((await expectMine(paymentId, 'failed')).receipt).toBeNull();
  });
});
