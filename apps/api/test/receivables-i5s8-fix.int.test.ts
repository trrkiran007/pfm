import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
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
 * I5 slice 8 fix pass over HTTP and PostgreSQL (synthetic data only):
 * - coordinator default Q5 (PAY-07, OQ-07): GET .../payments?reversalRequest=pending lists the payments with a waiting reversal
 *   request, cursor paged, staff only, isolated;
 * - architect m2 (PAY-03, BR-PAY-09): the staff detail answers the PaymentDetail schema, the captured gateway ids and a capture
 *   review where one applies (B10); list items carry no gateway field;
 * - architect m3, m4, m5, contract-tester D3 (PAY-06, BR-PAY-04, BR-PAY-06, BR-PAY-07, API-08): the preview takes fields and
 *   include, refuses an amount that is not digits, says which approvals the payment would wait for, answers 422 on an archived
 *   property (B8) and writes nothing at all (B9, the contract-tester's full snapshot);
 * - architect m7, contract-tester D1 and D2 (OQ-101): the fake checkout refuses an order already paid (409, no second capture),
 *   takes the tenant from the order's credential (never from the form), answers 5xx without a redirect when the webhook delivery
 *   is refused, and can defer the webhook (architect m8) so the server-to-server verify settles the payment; the failed attempt's
 *   webhook is recorded with a valid signature (B11).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let credentialId: string;
const units: Record<string, string> = {};
const WEB = 'http://web.example.test';
const today = () => todayIst(h);
const PREVIEW = (p: string) => `/properties/${p}/payments/offline/allocation-preview`;
const PAYMENTS = (p: string) => `/properties/${p}/payments`;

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

/** A UPI payment of 1,180.00 for a fresh invoice of the flat; answers the payment id. */
async function paidUpi(code: string, reference: string): Promise<string> {
  await freshInvoice(code);
  const res = await h.req('post', `/properties/${P}/payments/offline`, {
    token: a.accountant.accessToken,
    body: { accountId: await acct(code), mode: 'upi', amountMinor: 118_000, paymentDate: today(), reference },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function requestReversal(paymentId: string, reason = 'Recorded against the wrong flat') {
  const res = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests`, {
    token: a.accountant.accessToken,
    body: { reason },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  // The answer is the payment; its waiting request carries the id and version a decision names.
  return (res.body.reversalRequests as { id: string; state: string; version: number }[]).find(
    (x) => x.state === 'pending',
  )!;
}

/** Every row count a write could touch, plus number-series positions and non-denial audit rows (the contract-tester's P1). */
async function snapshot(p: string) {
  const [r] = await sql<Record<string, string>>(
    h,
    `SELECT
      (SELECT count(*) FROM receivables.payment WHERE property_id = $1)::text AS payment,
      (SELECT count(*) FROM receivables.payment_allocation WHERE property_id = $1)::text AS allocation,
      (SELECT count(*) FROM receivables.ledger_entry WHERE property_id = $1)::text AS ledger,
      (SELECT count(*) FROM receivables.advance_credit WHERE property_id = $1)::text AS advance,
      (SELECT count(*) FROM receivables.receipt WHERE property_id = $1)::text AS receipt,
      (SELECT count(*) FROM receivables.outbox_event WHERE property_id = $1)::text AS outbox,
      (SELECT count(*) FROM receivables.idempotency_key)::text AS idem,
      (SELECT md5(string_agg(to_jsonb(s)::text, ',' ORDER BY id)) FROM receivables.number_series s WHERE property_id = $1) AS series,
      (SELECT string_agg(id::text || ':' || version::text || ':' || balance_minor::text, ',' ORDER BY id) FROM receivables.billable_account WHERE property_id = $1) AS accounts,
      (SELECT string_agg(id::text || ':' || version::text || ':' || status, ',' ORDER BY id) FROM receivables.invoice WHERE property_id = $1) AS invoices,
      (SELECT count(*) FROM audit.audit_log WHERE property_id = $1 AND action <> 'access.denied')::text AS audit`,
    [p],
  );
  return r!;
}

beforeAll(async () => {
  h = await startHarness({ listen: true, fakeCheckout: { returnOrigins: [WEB] } });
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower F' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = Array.from({ length: 12 }, (_, i) => `F-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower F,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entity = await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Eight Fix Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entity.id as string}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHFIX0001', keySecret: 'SYNTH-KEY-FIX-0001', webhookSecret: 'SYNTH-WH-FIX-0001' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('PAY-07 / OQ-07 GET .../payments?reversalRequest=pending (the reversal queue, coordinator default Q5)', () => {
  it('PAY-07: only payments with a waiting reversal request are listed (a decided or absent request is not), newest first, cursor paged', async () => {
    const waitingOld = await paidUpi('F-1', 'UPI-FIX-Q5-01');
    const waitingNew = await paidUpi('F-2', 'UPI-FIX-Q5-02');
    const decided = await paidUpi('F-3', 'UPI-FIX-Q5-03');
    const none = await paidUpi('F-4', 'UPI-FIX-Q5-04');
    await requestReversal(waitingOld);
    await requestReversal(waitingNew);
    const r = await requestReversal(decided);
    const rejected = await h.req('post', `/properties/${P}/payments/${decided}/reversal-requests/${r.id}/reject`, {
      token: a.pm.accessToken,
      body: { version: r.version, reason: 'Not a duplicate' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);

    const all = await h.get(PAYMENTS(P), a.pm.accessToken, { reversalRequest: 'pending', limit: 200 });
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expectDocumented('listPayments', all, 'pending');
    const ids = (all.body.items as { id: string }[]).map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining([waitingOld, waitingNew]));
    expect(ids).not.toContain(decided);
    expect(ids).not.toContain(none);
    for (const item of all.body.items as { reversalRequests: { state: string }[] }[])
      expect(item.reversalRequests.some((x) => x.state === 'pending')).toBe(true);
    expect(ids.indexOf(waitingNew)).toBeLessThan(ids.indexOf(waitingOld));

    const first = await h.get(PAYMENTS(P), a.pm.accessToken, { reversalRequest: 'pending', limit: 1 });
    expect(first.body.items).toHaveLength(1);
    expect(first.body.pageInfo.hasNextPage).toBe(true);
    const next = await h.get(PAYMENTS(P), a.pm.accessToken, {
      reversalRequest: 'pending',
      limit: 1,
      cursor: first.body.pageInfo.nextCursor as string,
    });
    expect(next.status).toBe(200);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.items[0].id).not.toBe(first.body.items[0].id);
  });

  it('PAY-07: any other value of reversalRequest is 400 VALIDATION_FAILED', async () => {
    for (const v of ['approved', 'PENDING', 'true', '']) {
      const res = await h.get(PAYMENTS(P), a.pm.accessToken, { reversalRequest: v });
      expect(res.status, v).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('PAY-07 / BR-ACC-01: the queue is a staff read like the list: every staff role with payment read answers, the consumer is 403', async () => {
    for (const token of [admin, a.pm.accessToken, a.accountant.accessToken, a.auditor.accessToken]) {
      const res = await h.get(PAYMENTS(P), token, { reversalRequest: 'pending' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const consumer = await h.get(PAYMENTS(P), a.consumer.accessToken, { reversalRequest: 'pending' });
    expect(consumer.status).toBe(403);
  });

  it('@isolation BR-ACC-01 / NFR-08: another tenant gets 404 on this property and never sees its waiting requests on its own', async () => {
    // Self-contained: the isolation run (-t @isolation) skips the tests that would have made these rows.
    const waiting = await paidUpi('F-5', 'UPI-FIX-Q5-ISO');
    await requestReversal(waiting);
    const tb = await freshToken(h, b.admin);
    expect((await h.get(PAYMENTS(P), tb, { reversalRequest: 'pending' })).status).toBe(404);
    const own = await h.get(PAYMENTS(b.p1), tb, { reversalRequest: 'pending', limit: 200 });
    expect(own.status).toBe(200);
    expect(JSON.stringify(own.body)).not.toContain(waiting);
    const other = await h.get(PAYMENTS(a.p2), admin, { reversalRequest: 'pending', limit: 200 });
    expect(other.status).toBe(200);
    expect(JSON.stringify(other.body)).not.toContain(waiting);
  });
});

describe('PAY-06 / BR-PAY-04 / API-08 the allocation preview (architect m3, m4, m5; contract-tester D3)', () => {
  it('API-08: fields projects the answer; include is accepted; an unknown parameter stays 400', async () => {
    await freshInvoice('F-6');
    const account = await acct('F-6');
    const res = await preview(a.accountant.accessToken, {
      accountId: account,
      amountMinor: 1000,
      fields: 'allocatedMinor,advanceMinor',
      include: 'invoices',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['advanceMinor', 'allocatedMinor']);
    expect(
      (await preview(a.accountant.accessToken, { accountId: account, amountMinor: 1000, other: 'x' })).status,
    ).toBe(400);
  });

  it('BR-MNY-01 (D3): an amount that is not plain digits is 400 before any conversion (1e3, 0x10, padded, zero-led)', async () => {
    const account = await acct('F-6');
    for (const v of ['1e3', '0x10', ' 100 ', '0100', '+100', '9007199254740992']) {
      const res = await preview(a.accountant.accessToken, { accountId: account, amountMinor: v });
      expect(res.status, JSON.stringify(v)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expectDocumented('previewOfflineAllocation', res, `amount ${v}`);
    }
  });

  it('BR-PAY-07 / BR-PAY-06 / OQ-07 (architect m5): with the mode and date the answer names the approvals the payment would wait for; without them it is null', async () => {
    await freshInvoice('F-7');
    const account = await acct('F-7');
    const over = 2_000_001;
    const desk = await preview(a.frontDesk.accessToken, {
      accountId: account,
      amountMinor: over,
      mode: 'cash',
      paymentDate: today(),
    });
    expect(desk.status, JSON.stringify(desk.body)).toBe(200);
    expectShape('OfflineAllocationPreview', desk.body, 'desk');
    expect(desk.body.approvalsRequired).toEqual(['cash_limit']);
    const within = await preview(a.frontDesk.accessToken, {
      accountId: account,
      amountMinor: 2_000_000,
      mode: 'cash',
      paymentDate: today(),
    });
    expect(within.body.approvalsRequired).toEqual([]);
    // The limit is front desk's: the accountant's cash above it posts at once.
    const accountant = await preview(a.accountant.accessToken, {
      accountId: account,
      amountMinor: over,
      mode: 'cash',
      paymentDate: today(),
    });
    expect(accountant.body.approvalsRequired).toEqual([]);
    const old = new Date(`${today()}T00:00:00Z`);
    old.setUTCDate(old.getUTCDate() - 31);
    const backDated = await preview(a.accountant.accessToken, {
      accountId: account,
      amountMinor: 1000,
      mode: 'upi',
      paymentDate: old.toISOString().slice(0, 10),
    });
    expect(backDated.body.approvalsRequired).toEqual(['backdate']);
    const both = await preview(a.frontDesk.accessToken, {
      accountId: account,
      amountMinor: over,
      mode: 'cash',
      paymentDate: old.toISOString().slice(0, 10),
    });
    expect(both.body.approvalsRequired).toEqual(['cash_limit', 'backdate']);
    const unknown = await preview(a.accountant.accessToken, { accountId: account, amountMinor: 1000, mode: 'upi' });
    expect(unknown.body.approvalsRequired).toBeNull();
    expect(
      (await preview(a.accountant.accessToken, { accountId: account, amountMinor: 1000 })).body.approvalsRequired,
    ).toBeNull();
  });

  it('BR-PAY-06 / OQ-105: the preview refuses what the record refuses: a future date is 400, front desk naming a non-cash mode is 403', async () => {
    const account = await acct('F-7');
    const next = new Date(`${today()}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    const future = await preview(a.accountant.accessToken, {
      accountId: account,
      amountMinor: 1000,
      mode: 'upi',
      paymentDate: next.toISOString().slice(0, 10),
    });
    expect(future.status).toBe(400);
    const desk = await preview(a.frontDesk.accessToken, {
      accountId: account,
      amountMinor: 1000,
      mode: 'upi',
      paymentDate: today(),
    });
    expect(desk.status).toBe(403);
  });

  it('PAY-06 (B8): a preview on an archived property is 422 PROPERTY_ARCHIVED', async () => {
    const p = await createProperty(h, a.admin.accessToken, `Fix Archived ${h.ids.next().slice(-8)}`);
    const archive = await h.post(`/properties/${p}/archive`, a.admin.accessToken, { version: 1 });
    expect(archive.status, JSON.stringify(archive.body)).toBe(200);
    const res = await preview(await freshToken(h, a.admin), { accountId: h.ids.next(), amountMinor: 100 }, p);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('PROPERTY_ARCHIVED');
    expectDocumented('previewOfflineAllocation', res, 'archived');
  });

  it('PAY-06 (B9): previews by every recording role write nothing at all (every receivables count, the series, versions, audit)', async () => {
    await freshInvoice('F-8');
    const account = await acct('F-8');
    const before = await snapshot(P);
    for (const t of [admin, a.pm.accessToken, a.accountant.accessToken, a.frontDesk.accessToken]) {
      const r = await preview(t, { accountId: account, amountMinor: 500_000, mode: 'cash', paymentDate: today() });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    expect(await snapshot(P)).toEqual(before);
  });
});

describe('PAY-01 / PAY-03 / OQ-101 the fake checkout step and the staff gateway block (architect m2, m7, m8; D1, D2)', () => {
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
  const eventsOf = async (tenantId: string) =>
    Number(
      (
        await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.gateway_event WHERE tenant_id = $1`, [
          tenantId,
        ])
      )[0]!.n,
    );
  const returnOf = (paymentId: string) => `${WEB}/app/my-billing/payments/${paymentId}/return`;

  it('OQ-101 (D1): an order already paid is refused: the page and a second pay answer 409, no second capture and no second event', async () => {
    const resident = await consumerFor('+919800000971', 'F-9', 'Fix Paid Twice');
    const { inv, paymentId, orderId } = await openOrder('F-9', resident);
    expect((await submit(orderId, 'pay', { return: returnOf(paymentId) })).status).toBe(303);
    expect((await invoiceOf(inv)).status).toBe('paid');
    const events = await eventsOf(a.tenantId);
    const again = await page(orderId, { return: returnOf(paymentId) });
    expect(again.status).toBe(409);
    expect(again.headers['content-type']).toMatch(/^text\/html/);
    expect(again.text).not.toMatch(/<button[^>]*>Pay/);
    const second = await submit(orderId, 'pay', { return: returnOf(paymentId) });
    expect(second.status).toBe(409);
    expect(second.headers.location).toBeUndefined();
    expect(await eventsOf(a.tenantId)).toBe(events);
    const gateway = h.built.paymentGateway as unknown as { payments: Map<string, { orderId: string | null }> };
    expect([...gateway.payments.values()].filter((p) => p.orderId === orderId)).toHaveLength(1);
  });

  it('OQ-101 (D2): the tenant comes from the order’s credential: no tenant is needed on the page, and a tenant in the form is ignored', async () => {
    const resident = await consumerFor('+919800000972', 'F-10', 'Fix Tenant Source');
    const { inv, paymentId, orderId } = await openOrder('F-10', resident);
    const shown = await page(orderId, { return: returnOf(paymentId) });
    expect(shown.status).toBe(200);
    expect(shown.text).not.toContain('name="tenantId"');
    const beforeB = await eventsOf(b.tenantId);
    const res = await submit(orderId, 'pay', { tenantId: b.tenantId, return: returnOf(paymentId) });
    expect(res.status).toBe(303);
    expect(await eventsOf(b.tenantId)).toBe(beforeB);
    expect((await invoiceOf(inv)).status).toBe('paid');
    const sent = h.fakeCheckout!.deliveries.filter((d) => d.orderId === orderId);
    expect(sent.map((d) => [d.tenantId, d.credentialId])).toEqual([[a.tenantId, credentialId]]);
  });

  it('OQ-101 (architect m7): when the webhook delivery is refused the step answers 502 with an error page and no redirect with captured', async () => {
    const resident = await consumerFor('+919800000973', 'F-11', 'Fix Refused Delivery');
    const { inv, paymentId, orderId } = await openOrder('F-11', resident);
    const port = h.fakeCheckout! as unknown as { complete: (...x: unknown[]) => Promise<Record<string, unknown>> };
    const original = port.complete;
    port.complete = async (...x: unknown[]) => ({ ...(await original(...x)), signature: 'f'.repeat(64) });
    try {
      const res = await submit(orderId, 'pay', { return: returnOf(paymentId) });
      expect(res.status).toBe(502);
      expect(res.headers.location).toBeUndefined();
      expect(res.headers['content-type']).toMatch(/^text\/html/);
      expect(res.text).not.toContain('captured');
    } finally {
      port.complete = original;
    }
    expect((await invoiceOf(inv)).status).toBe('posted');
  });

  it('PAY-03 / BR-PAY-01 (architect m8): with the webhook deferred, the browser returns first; the server-to-server verify settles the payment and the late webhook changes nothing', async () => {
    const resident = await consumerFor('+919800000974', 'F-12', 'Fix Deferred Hook');
    const { inv, paymentId, orderId } = await openOrder('F-12', resident);
    const port = h.fakeCheckout!;
    port.deferWebhooks = true;
    let res;
    try {
      res = await submit(orderId, 'pay', { return: returnOf(paymentId) });
    } finally {
      port.deferWebhooks = false;
    }
    expect(res.status).toBe(303);
    const fragment = new URLSearchParams(new URL(res.headers.location as string).hash.slice(1));
    expect(fragment.get('status')).toBe('captured');
    const deferred = port.deliveries.filter((d) => d.orderId === orderId);
    expect(deferred).toHaveLength(1);
    expect(deferred[0]!.deferred).toBe(true);
    const [events] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.gateway_event WHERE gateway_event_id = $1`,
      [deferred[0]!.eventId],
    );
    expect(events!.n).toBe('0');
    expect((await invoiceOf(inv)).status).toBe('posted');

    const v = await h.req('post', `/me/payments/${paymentId}/verify`, {
      token: resident,
      body: { gatewayPaymentId: fragment.get('gateway_payment_id'), signature: fragment.get('signature') },
      query: { propertyId: P },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body).toMatchObject({ state: 'success', receipt: { state: 'issued' } });
    expect((await invoiceOf(inv)).status).toBe('paid');

    const late = await h
      .req('post', `/webhooks/payments/razorpay/${deferred[0]!.tenantId}/${deferred[0]!.credentialId}`, {
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': deferred[0]!.signature,
          'x-razorpay-event-id': deferred[0]!.eventId,
        },
      })
      .send(Buffer.from(deferred[0]!.rawBody).toString('utf8'));
    expect(late.status).toBe(200);
    const [row] = await sql<{ outcome: string; signature_valid: boolean }>(
      h,
      `SELECT outcome, signature_valid FROM receivables.gateway_event WHERE gateway_event_id = $1`,
      [deferred[0]!.eventId],
    );
    expect(row).toMatchObject({ signature_valid: true, outcome: 'duplicate' });
    const [receipts] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.receipt WHERE payment_id = $1`,
      [paymentId],
    );
    expect(receipts!.n).toBe('1');
  });

  it('PAY-03 (B11): a failed attempt delivers a signed payment.failed webhook that is recorded with a valid signature; the order stays payable', async () => {
    const resident = await consumerFor('+919800000975', 'F-1', 'Fix Failed Attempt');
    const { inv, paymentId, orderId } = await openOrder('F-1', resident);
    const res = await submit(orderId, 'fail', { return: returnOf(paymentId) });
    expect(res.status).toBe(303);
    const sent = h.fakeCheckout!.deliveries.filter((d) => d.orderId === orderId);
    expect(sent).toHaveLength(1);
    const [row] = await sql<{ event_type: string; signature_valid: boolean; outcome: string | null }>(
      h,
      `SELECT event_type, signature_valid, outcome FROM receivables.gateway_event WHERE gateway_event_id = $1`,
      [sent[0]!.eventId],
    );
    expect(row).toMatchObject({ event_type: 'payment.failed', signature_valid: true });
    expect(row!.outcome).not.toBeNull();
    expect((await invoiceOf(inv)).status).toBe('posted');
    expect((await page(orderId, { return: returnOf(paymentId) })).status).toBe(200);
  });

  it('PAY-03 / BR-PAY-09 (architect m2, B10): the staff detail answers PaymentDetail with the captured gateway ids; a second capture is its own payment flagged second_capture; list items carry no gateway field', async () => {
    const resident = await consumerFor('+919800000976', 'F-2', 'Fix Gateway Block');
    const { paymentId, orderId } = await openOrder('F-2', resident);
    const res = await submit(orderId, 'pay', { return: returnOf(paymentId) });
    const fragment = new URLSearchParams(new URL(res.headers.location as string).hash.slice(1));
    const detail = await h.get(`/properties/${P}/payments/${paymentId}`, a.accountant.accessToken);
    expect(detail.status).toBe(200);
    expectShape('PaymentDetail', detail.body, 'captured detail');
    expect(detail.body.gateway).toEqual({
      orderId,
      paymentId: fragment.get('gateway_payment_id'),
      captureReview: null,
    });

    // A second capture at the gateway (the real hosted checkout refuses it; the fake gateway is driven directly here).
    const gateway = h.built.paymentGateway as unknown as {
      checkout(orderId: string): Promise<{ payment: { paymentId: string } }>;
      signedDelivery(
        type: 'payment.captured',
        payment: unknown,
      ): Promise<{ rawBody: Uint8Array; signature: string; eventId: string; credentialId: string }>;
    };
    const extra = await gateway.checkout(orderId);
    const delivery = await gateway.signedDelivery('payment.captured', extra.payment);
    const hook = await h
      .req('post', `/webhooks/payments/razorpay/${a.tenantId}/${delivery.credentialId}`, {
        headers: {
          'content-type': 'application/json',
          'x-razorpay-signature': delivery.signature,
          'x-razorpay-event-id': delivery.eventId,
        },
      })
      .send(Buffer.from(delivery.rawBody).toString('utf8'));
    expect(hook.status).toBe(200);
    const list = await h.get(PAYMENTS(P), a.accountant.accessToken, { mode: 'online', limit: 200 });
    for (const item of list.body.items as Record<string, unknown>[]) expect(Object.keys(item)).not.toContain('gateway');
    const details = await Promise.all(
      (list.body.items as { id: string }[]).map(
        async (x) => (await h.get(`/properties/${P}/payments/${x.id}`, a.accountant.accessToken)).body,
      ),
    );
    const flagged = details.find(
      (d) => d.gateway?.orderId === orderId && d.gateway?.paymentId === extra.payment.paymentId,
    );
    expect(flagged, JSON.stringify(details.map((d) => d.gateway))).toBeDefined();
    expect(flagged!.id).not.toBe(paymentId);
    expect(flagged!.gateway.captureReview).toBe('second_capture');
  });

  it('@isolation BR-ACC-01: another tenant reading this tenant’s payment detail gets 404 and one denial row', async () => {
    const id = await paidUpi('F-3', 'UPI-FIX-ISO-DETAIL');
    const before = Number((await denialRows(h, id))[0]!.n);
    expect((await h.get(`/properties/${P}/payments/${id}`, await freshToken(h, b.admin))).status).toBe(404);
    expect(Number((await denialRows(h, id))[0]!.n) - before).toBe(1);
  });
});
