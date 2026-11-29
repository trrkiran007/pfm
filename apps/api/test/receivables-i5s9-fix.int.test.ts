import type { FakePaymentGateway, FakeReceivablesObjectStore } from '@propsquare/infrastructure-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { receiptWorker, type ReceiptWorker } from './support/e2e-receipts';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I5 slice 9 fix pass over HTTP (owner rulings R1, R3 to R6; coordinator defaults C1, C2, C4, C5, C7; contract-tester gaps B2, B3,
 * B5). The convenience fee flag is off at platform level (R1), so every fee test here switches it on for its tenant. The stored
 * settlement lag (happy, validation, permission, version, flag off, isolation); the import's 409 and 404 and limit; the optional
 * Idempotency-Key and per-receipt cap of the copies and the auditor's 403; the order answer's fee fields and checkout restriction
 * and the daily summary's fee line; every P1 endpoint from another tenant and another property: an exact 404 and an exact count of
 * denial rows per entity. Synthetic data and the fake gateway only.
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
let objects: FakeReceivablesObjectStore;
let receipts: ReceiptWorker;
let resident: string;
const units: Record<string, string> = {};
const KEY_SECRET = 'SYNTH-KEY-SECRET-S9F-0001';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S9F-0001';

const tok = (p: { accessToken: string }) => p.accessToken;
const setFlag = async (key: string, enabled: boolean, tenantId = a.tenantId) => {
  const r = await h.put('/platform/feature-flags', w.platformToken, { key, enabled, tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const order = (token: string, body: unknown, p = P) =>
  h.req('post', `/properties/${p}/payments/online/orders`, { token, body, headers: { 'Idempotency-Key': newKey(h) } });
const webhook = (d: { rawBody: Uint8Array; signature: string; eventId: string }) =>
  h
    .req('post', `/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`, {
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': d.signature,
        'x-razorpay-event-id': d.eventId,
      },
    })
    .send(Buffer.from(d.rawBody).toString('utf8'));
async function capture(orderId: string, opts: { method?: string } = {}) {
  const paid = await gateway.checkout(orderId, opts);
  const hook = await webhook(gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET));
  expect(hook.status, JSON.stringify(hook.body)).toBe(200);
  return paid.payment;
}
async function freshInvoice(code = 'F-1'): Promise<string> {
  const res = await postInvoice(h, admin, P, unitBody(units[code]!, [LINE]));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
const FEES = (p = P) => `/properties/${p}/payment-settings/convenience-fees`;
const LAG = (p = P) => `/properties/${p}/payment-settings/settlement-lag`;
const S = (p = P) => `/properties/${p}/settlements`;
const R = (receiptId: string, p = P) => `/properties/${p}/receipts/${receiptId}`;
async function setCardFee() {
  const current = await h.get(FEES(), admin);
  expect(current.status, JSON.stringify(current.body)).toBe(200);
  const res = await h.patch(FEES(), admin, {
    version: current.body.version,
    rules: { card: { bearer: 'payer', fixedMinor: 0, percentBp: 200 } },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
async function upload(text: string, token = tok(a.accountant)) {
  const u = await h.post(`${S()}/uploads`, token, {});
  expect(u.status, JSON.stringify(u.body)).toBe(201);
  objects.objects.set(u.body.key as string, { body: new TextEncoder().encode(text), contentType: 'text/csv' });
  return u.body.key as string;
}
const importBody = (uploadKey: string, over: Record<string, unknown> = {}) => ({
  uploadKey,
  collectingEntityId: entityId,
  periodFrom: todayIst(h),
  periodTo: todayIst(h),
  ...over,
});
async function cashReceipt(): Promise<string> {
  await freshInvoice('F-1');
  const account = (await accountOf(h, P, units['F-1']!))!.id;
  const res = await h.req('post', `/properties/${P}/payments/offline`, {
    token: tok(a.accountant),
    body: { accountId: account, mode: 'cash', amountMinor: 118_000, paymentDate: todayIst(h) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.receipt.id as string;
}
const allDenials = async () =>
  Number(
    (await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied'`))[0]!
      .n,
  );
const denials = async (entity: string) => Number((await denialRows(h, entity))[0]!.n);

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  gateway = h.built.paymentGateway as FakePaymentGateway;
  objects = h.built.receivablesObjects as FakeReceivablesObjectStore;
  receipts = receiptWorker(h, 'https://app.example.test');
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower F' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['F-1', 'F-2'].map((c) => `${c},Flat,Tower F,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entity = await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Nine Fix Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  entityId = entity.id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHS9F001', keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const members =
    [header, `Slice Nine Fix Resident,+919800000992,,en,,F-1,owner,2026-01-01,,yes`].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, members)).status).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, '+919800000992', { displayName: 'Slice Nine Fix Resident' });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  resident = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('R1 the convenience fee flag is off by default', () => {
  it('R1 / Q-12: with no tenant override the fee routes are 404 FEATURE_DISABLED and an order by card is the open total, no fee fields', async () => {
    const res = await h.get(FEES(), admin);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('FEATURE_DISABLED');
    const o = await order(admin, { invoiceIds: [await freshInvoice()], method: 'card' });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    expect(o.body.amountMinor).toBe(118_000);
    for (const k of ['convenienceFee', 'orderAmountMinor', 'checkoutRestriction']) expect(k in o.body, k).toBe(false);
    const flags = await h.get('/platform/feature-flags', w.platformToken);
    expect(JSON.stringify(flags.body)).toContain('"pay.convenience_fee":false');
  });
});

describe('PAY-09 R4 C1 the fee fields over HTTP (the flag switched on for the tenant)', () => {
  beforeAll(async () => {
    await setFlag('pay.convenience_fee', true);
    await setCardFee();
  });
  afterAll(async () => {
    await setFlag('pay.convenience_fee', false);
  });

  it('R4 / C1: the order answer carries the fee line, the order amount and the checkout restriction; an absorbed method none of them', async () => {
    const o = await order(admin, { invoiceIds: [await freshInvoice()], method: 'card' });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    expectDocumented('createOnlinePaymentOrder', o, 'card');
    expectShape('OnlinePayment', o.body, 'card');
    expect(o.body).toMatchObject({
      amountMinor: 118_000,
      convenienceFee: { method: 'card', amountMinor: 2_360 },
      orderAmountMinor: 120_360,
      checkoutRestriction: { method: 'card' },
    });
    const upi = await order(admin, { invoiceIds: [await freshInvoice()], method: 'upi' });
    for (const k of ['convenienceFee', 'orderAmountMinor', 'checkoutRestriction']) expect(k in upi.body, k).toBe(false);
    const mine = await h.req('post', `/me/invoices/${await freshInvoice()}/pay`, {
      token: resident,
      body: { method: 'card' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    expect(mine.body.checkoutRestriction).toEqual({ method: 'card' });
  });

  it('C1: paid by another method the order posts, its detail shows captureReview method_mismatch; by its own method none', async () => {
    const inv = await freshInvoice();
    const o = await order(admin, { invoiceIds: [inv], method: 'card' });
    await capture(o.body.checkout.orderId, { method: 'upi' });
    const detail = await h.get(`/properties/${P}/payments/${o.body.paymentId}`, tok(a.accountant));
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.state).toBe('success');
    expect(detail.body.gateway).toMatchObject({
      captureReview: 'method_mismatch',
      convenienceFee: { method: 'card', amountMinor: 2_360 },
    });
    const inv2 = await freshInvoice();
    const o2 = await order(admin, { invoiceIds: [inv2], method: 'card' });
    await capture(o2.body.checkout.orderId);
    const d2 = await h.get(`/properties/${P}/payments/${o2.body.paymentId}`, tok(a.accountant));
    expect(d2.body.gateway.captureReview).toBeNull();
  });

  it('B5 / ADR-0007: replaying an order’s Idempotency-Key with another method is 422 IDEMPOTENCY_KEY_REUSED (the request hash covers the method); the same body replays the first order', async () => {
    const inv = await freshInvoice();
    const key = newKey(h);
    const send = (method: string) =>
      h.req('post', `/properties/${P}/payments/online/orders`, {
        token: admin,
        body: { invoiceIds: [inv], method },
        headers: { 'Idempotency-Key': key },
      });
    const first = await send('card');
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await send('card');
    expect(again.status).toBe(201);
    expect(again.body.paymentId).toBe(first.body.paymentId);
    const other = await send('upi');
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expectDocumented('createOnlinePaymentOrder', other, 'other method');
    expect(
      await sql(h, `SELECT id FROM receivables.payment WHERE order_invoice_ids @> jsonb_build_array($1::text)`, [inv]),
    ).toHaveLength(1);
  });

  it('R4: the daily summary carries the day’s fee line for the unrestricted readers; front desk’s own bucket has none', async () => {
    const day = await h.get(`/properties/${P}/collections/daily`, tok(a.accountant), { date: todayIst(h) });
    expect(day.status, JSON.stringify(day.body)).toBe(200);
    expectDocumented('getDailyCollections', day, 'with fees');
    expect(day.body.convenienceFees.amountMinor % 2_360).toBe(0);
    expect(day.body.convenienceFees.count).toBeGreaterThanOrEqual(2);
    const desk = await h.get(`/properties/${P}/collections/daily`, tok(a.frontDesk), { date: todayIst(h) });
    expect(desk.status).toBe(200);
    expect('convenienceFees' in desk.body).toBe(false);
  });
});

describe('PAY-11 R6 the settlement lag over HTTP', () => {
  it('R6 / R9: read at the shared version (5 by default); changed by tenant admin and property manager; a stale version is 409; 31 days is 400', async () => {
    const first = await h.get(LAG(), tok(a.auditor));
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expectDocumented('getSettlementLag', first, 'read');
    expectShape('SettlementLag', first.body, 'read');
    expect(first.body.settlementLagDays).toBe(5);
    const changed = await h.patch(LAG(), tok(a.pm), { version: first.body.version, settlementLagDays: 2 });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expectDocumented('updateSettlementLag', changed, 'patch');
    expect(changed.body).toEqual({ settlementLagDays: 2, version: first.body.version + 1 });
    const settings = await h.get(`/properties/${P}/payment-settings`, admin);
    expect(settings.body.version).toBe(changed.body.version);
    const stale = await h.patch(LAG(), admin, { version: first.body.version, settlementLagDays: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expectDocumented('updateSettlementLag', stale, 'stale');
    const bad = await h.patch(LAG(), admin, { version: changed.body.version, settlementLagDays: 31 });
    expect(bad.status).toBe(400);
    expectDocumented('updateSettlementLag', bad, 'bad');
    for (const p of [a.accountant, a.auditor, a.frontDesk])
      expect((await h.patch(LAG(), tok(p), { version: changed.body.version, settlementLagDays: 1 })).status).toBe(403);
    for (const p of [a.frontDesk, a.consumer]) expect((await h.get(LAG(), tok(p))).status).toBe(403);
    const back = await h.patch(LAG(), admin, { version: changed.body.version, settlementLagDays: 0 });
    expect(back.status).toBe(200);
  });

  it('Q-12: with pay.settlement_import off the lag routes are 404 FEATURE_DISABLED', async () => {
    await setFlag('pay.settlement_import', false);
    try {
      for (const [opId, res] of [
        ['getSettlementLag', await h.get(LAG(), admin)],
        ['updateSettlementLag', await h.patch(LAG(), admin, { version: 1, settlementLagDays: 1 })],
      ] as const) {
        expect(res.status, opId).toBe(404);
        expect(res.body.error.code, opId).toBe('FEATURE_DISABLED');
        expectDocumented(opId, res, `${opId} off`);
      }
    } finally {
      await setFlag('pay.settlement_import', true);
    }
  });
});

describe('PAY-11 C2 C4 C5 the import over HTTP', () => {
  it('C2: the same bytes again with the same parameters are 200; with another period 409 INVALID_STATE naming the first', async () => {
    const text = 'entity_id,type,amount,fee,tax\npay_SYNTHHTTPC2001,payment,100,0,0';
    const first = await h.post(`${S()}/import`, tok(a.accountant), importBody(await upload(text)));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ settlementLagDays: 0 });
    const same = await h.post(`${S()}/import`, tok(a.accountant), importBody(await upload(text)));
    expect(same.status).toBe(200);
    const other = await h.post(
      `${S()}/import`,
      tok(a.accountant),
      importBody(await upload(text), { periodFrom: '2026-11-01', periodTo: '2026-11-02' }),
    );
    expect(other.status).toBe(409);
    expectDocumented('importSettlementReport', other, 'other period');
    expect(other.body.error).toMatchObject({
      code: 'INVALID_STATE',
      details: [{ reason: 'file_imported_with_other_parameters', importId: first.body.id }],
    });
  });

  it('C5 @isolation: another tenant’s collecting entity is an audited 404 (one denial row for the entity)', async () => {
    const theirs = (
      await sql<{ id: string }>(h, `SELECT id FROM receivables.collecting_entity WHERE tenant_id = $1 LIMIT 1`, [
        b.tenantId,
      ])
    )[0];
    const otherEntity = theirs?.id ?? h.ids.next();
    const before = await denials(otherEntity);
    const res = await h.post(
      `${S()}/import`,
      tok(a.accountant),
      importBody(await upload('entity_id,type,amount,fee,tax\n'), { collectingEntityId: otherEntity }),
    );
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expectDocumented('importSettlementReport', res, 'other entity');
    expect((await denials(otherEntity)) - before).toBe(1);
  });
});

describe('RCT-07 R3 C7 the copies over HTTP', () => {
  it('R3: the auditor gets 403 on a re-print and a re-send and still reads the copies', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    for (const path of ['reprints', 'resend']) {
      const r = await h.post(`${R(receiptId)}/${path}`, tok(a.auditor), {});
      expect(r.status, path).toBe(403);
      expect(r.body.error.code).toBe('FORBIDDEN');
    }
    expect((await h.get(`${R(receiptId)}/reprints`, tok(a.auditor))).status).toBe(200);
  });

  it('C7 / ADR-0007: an Idempotency-Key repeat answers the first copy (202, one row); a malformed key is 400, a reused one 422; no key, a new copy', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    const key = newKey(h);
    const one = await h.req('post', `${R(receiptId)}/reprints`, {
      token: tok(a.accountant),
      body: {},
      headers: { 'Idempotency-Key': key },
    });
    const two = await h.req('post', `${R(receiptId)}/reprints`, {
      token: tok(a.accountant),
      body: {},
      headers: { 'Idempotency-Key': key },
    });
    expect([one.status, two.status]).toEqual([202, 202]);
    expect(two.body).toEqual(one.body);
    const reused = await h.req('post', `${R(receiptId)}/resend`, {
      token: tok(a.accountant),
      body: {},
      headers: { 'Idempotency-Key': key },
    });
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expectDocumented('resendReceipt', reused, 'reused');
    const malformed = await h.req('post', `${R(receiptId)}/reprints`, {
      token: tok(a.accountant),
      body: {},
      headers: { 'Idempotency-Key': 'bad key' },
    });
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('IDEMPOTENCY_KEY_INVALID');
    expectDocumented('requestReceiptReprint', malformed, 'malformed');
    const fresh = await h.post(`${R(receiptId)}/reprints`, tok(a.accountant), {});
    expect(fresh.status).toBe(202);
    expect(fresh.body.id).not.toBe(one.body.id);
    expect(await sql(h, `SELECT id FROM receivables.receipt_reprint WHERE receipt_id = $1`, [receiptId])).toHaveLength(
      2,
    );
  });

  it('C7: the sixth re-send of one receipt within the hour is 429 naming the receipt scope', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    const answers: number[] = [];
    for (let i = 0; i < 6; i++)
      answers.push((await h.post(`${R(receiptId)}/resend`, i % 2 ? tok(a.pm) : tok(a.accountant), {})).status);
    expect(answers).toEqual([202, 202, 202, 202, 202, 429]);
    const last = await h.post(`${R(receiptId)}/resend`, tok(a.frontDesk), {});
    expect(last.status).toBe(429);
    expect(last.body.error.details).toEqual([{ window: '1h', limit: 5, scope: 'receipt' }]);
    expectDocumented('resendReceipt', last, 'cap');
    expect((await h.post(`${R(receiptId)}/reprints`, tok(a.frontDesk), {})).status).toBe(202);
  });
});

describe('RCT-07 C7 fix 2 the limits count only a copy that will be written (over HTTP)', () => {
  const resend = (receiptId: string, token: string, key?: string, p = P) =>
    h.req('post', `${R(receiptId, p)}/resend`, { token, body: {}, headers: key ? { 'Idempotency-Key': key } : {} });

  it('RCT-07 / C7: a keyed re-send repeated 6 times answers 202 six times with one row and counts once against the cap', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    const key = newKey(h);
    const answers = [];
    for (let i = 0; i < 6; i++) answers.push(await resend(receiptId, tok(a.accountant), key));
    expect(answers.map((r) => r.status)).toEqual([202, 202, 202, 202, 202, 202]);
    for (const r of answers) expect(r.body).toEqual(answers[0]!.body);
    expect(await sql(h, `SELECT id FROM receivables.receipt_reprint WHERE receipt_id = $1`, [receiptId])).toHaveLength(
      1,
    );
    // Counted once: four more re-sends reach the cap of 5; the next is 429.
    const more = [];
    for (let i = 0; i < 5; i++) more.push((await resend(receiptId, tok(a.pm))).status);
    expect(more).toEqual([202, 202, 202, 202, 429]);
  });

  it('RCT-07 / C7 / ADR-0007: after the cap is reached a replay of the first keyed re-send returns the first answer', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    const key = newKey(h);
    const first = await resend(receiptId, tok(a.accountant), key);
    expect(first.status).toBe(202);
    const rest = [];
    for (let i = 0; i < 5; i++) rest.push((await resend(receiptId, tok(a.pm))).status);
    expect(rest).toEqual([202, 202, 202, 202, 429]);
    const replay = await resend(receiptId, tok(a.accountant), key);
    expect(replay.status).toBe(202);
    expect(replay.body).toEqual(first.body);
  });

  it('RCT-07 C7 @isolation NFR-08: staff of another property sending 6 re-sends of this property’s receipt get 404 each with denial rows; this property’s accountant can still re-send', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    const before = await denials(receiptId);
    const theirs = [];
    for (let i = 0; i < 6; i++) theirs.push(await resend(receiptId, tok(a.pm2), undefined, a.p2));
    expect(theirs.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404]);
    for (const r of theirs) expect(r.body.error.code).toBe('NOT_FOUND');
    expect((await denials(receiptId)) - before).toBe(6);
    const mine = await resend(receiptId, tok(a.accountant));
    expect(mine.status, JSON.stringify(mine.body)).toBe(202);
  });

  it('RCT-07 / RCT-01: re-sends refused 409 before the first render do not count; after the render 5 re-sends go out', async () => {
    const receiptId = await cashReceipt();
    const refused = [];
    for (let i = 0; i < 6; i++) refused.push(await resend(receiptId, tok(a.accountant)));
    expect(refused.map((r) => r.status)).toEqual([409, 409, 409, 409, 409, 409]);
    for (const r of refused) expect(r.body.error.details).toEqual([{ reason: 'pdf_not_rendered' }]);
    await receipts.renderAll(P);
    const after = [];
    for (let i = 0; i < 6; i++) after.push((await resend(receiptId, admin)).status);
    expect(after).toEqual([202, 202, 202, 202, 202, 429]);
  });
});

describe('B2 B3 every P1 endpoint from another tenant and another property: an exact 404 and exact denial rows', () => {
  it('B2 / B3 @isolation: the settlement import, its lines and the copies of a receipt answer 404 to another tenant and another property, one denial row per call and entity', async () => {
    const imp = await h.post(
      `${S()}/import`,
      tok(a.accountant),
      importBody(await upload('entity_id,type,amount,fee,tax\npay_SYNTHB2000001,payment,1,0,0')),
    );
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    const importId = imp.body.id as string;
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    const copy = await h.post(`${R(receiptId)}/reprints`, tok(a.accountant), {});
    expect(copy.status).toBe(202);
    await receipts.renderCopies(P);
    const reprintId = copy.body.id as string;
    const cases: [string, string, () => Promise<{ status: number; body: { error?: { code: string } } }>][] = [
      ['getSettlementImport', importId, () => h.get(`${S(b.p1)}/imports/${importId}`, tok(b.admin))],
      ['getSettlementImport', importId, () => h.get(`${S()}/imports/${importId}`, tok(a.pm2))],
      ['listSettlementLines', importId, () => h.get(`${S(b.p1)}/imports/${importId}/lines`, tok(b.admin))],
      ['listSettlementLines', importId, () => h.get(`${S()}/imports/${importId}/lines`, tok(a.pm2))],
      ['requestReceiptReprint', receiptId, () => h.post(`${R(receiptId, b.p1)}/reprints`, tok(b.admin), {})],
      ['requestReceiptReprint', receiptId, () => h.post(`${R(receiptId)}/reprints`, tok(a.pm2), {})],
      ['resendReceipt', receiptId, () => h.post(`${R(receiptId, b.p1)}/resend`, tok(b.admin), {})],
      ['resendReceipt', receiptId, () => h.post(`${R(receiptId)}/resend`, tok(a.pm2), {})],
      ['listReceiptReprints', receiptId, () => h.get(`${R(receiptId, b.p1)}/reprints`, tok(b.admin))],
      ['listReceiptReprints', receiptId, () => h.get(`${R(receiptId)}/reprints`, tok(a.pm2))],
      [
        'getReceiptReprintPdfLink',
        reprintId,
        () => h.get(`${R(receiptId, b.p1)}/reprints/${reprintId}/pdf`, tok(b.admin)),
      ],
      // Staff of another property are refused at the property, naming the receipt of the path.
      ['getReceiptReprintPdfLink', receiptId, () => h.get(`${R(receiptId)}/reprints/${reprintId}/pdf`, tok(a.pm2))],
    ];
    for (const [opId, entity, call] of cases) {
      const before = await denials(entity);
      const res = await call();
      expect(res.status, opId).toBe(404);
      expect(res.body.error?.code, opId).toBe('NOT_FOUND');
      expectDocumented(opId, res as never, `${opId} isolation`);
      expect((await denials(entity)) - before, `${opId} denial rows`).toBe(1);
    }
  });

  it('B2 / B3 @isolation: the settings, the day’s fee line, the upload, the import, the lists and the quote answer 404 to another tenant and another property, one denial row per call', async () => {
    await setFlag('pay.convenience_fee', true);
    await setFlag('pay.convenience_fee', true, b.tenantId);
    try {
      const invoiceId = await freshInvoice();
      const cases: [string, () => Promise<{ status: number; body: { error?: { code: string } } }>][] = [
        ['getConvenienceFees', () => h.get(FEES(), tok(b.admin))],
        ['getConvenienceFees', () => h.get(FEES(), tok(a.pm2))],
        [
          'updateConvenienceFees',
          () =>
            h.patch(FEES(), tok(b.admin), {
              version: 1,
              rules: { upi: { bearer: 'property', fixedMinor: 0, percentBp: 0 } },
            }),
        ],
        [
          'updateConvenienceFees',
          () =>
            h.patch(FEES(), tok(a.pm2), {
              version: 1,
              rules: { upi: { bearer: 'property', fixedMinor: 0, percentBp: 0 } },
            }),
        ],
        ['getDailyConvenienceFees', () => h.get(`/properties/${P}/collections/daily/convenience-fees`, tok(b.admin))],
        ['getDailyConvenienceFees', () => h.get(`/properties/${P}/collections/daily/convenience-fees`, tok(a.pm2))],
        ['getSettlementLag', () => h.get(LAG(), tok(b.admin))],
        ['getSettlementLag', () => h.get(LAG(), tok(a.pm2))],
        ['updateSettlementLag', () => h.patch(LAG(), tok(b.admin), { version: 1, settlementLagDays: 1 })],
        ['updateSettlementLag', () => h.patch(LAG(), tok(a.pm2), { version: 1, settlementLagDays: 1 })],
        ['requestSettlementUpload', () => h.post(`${S()}/uploads`, tok(b.admin), {})],
        ['requestSettlementUpload', () => h.post(`${S()}/uploads`, tok(a.pm2), {})],
        ['listSettlementImports', () => h.get(`${S()}/imports`, tok(b.admin))],
        ['listSettlementImports', () => h.get(`${S()}/imports`, tok(a.pm2))],
        [
          'importSettlementReport',
          () =>
            h.post(
              `${S()}/import`,
              tok(b.admin),
              importBody(`receivables/${a.tenantId}/${P}/settlements/${h.ids.next()}`),
            ),
        ],
        [
          'importSettlementReport',
          () =>
            h.post(
              `${S()}/import`,
              tok(a.pm2),
              importBody(`receivables/${a.tenantId}/${P}/settlements/${h.ids.next()}`),
            ),
        ],
        [
          'getMyInvoicePayQuote',
          () => h.get(`/me/invoices/${invoiceId}/pay-quote`, tok(b.consumer), { propertyId: b.p1 }),
        ],
      ];
      for (const [opId, call] of cases) {
        const before = await allDenials();
        const res = await call();
        expect(res.status, opId).toBe(404);
        expect(res.body.error?.code, opId).toBe('NOT_FOUND');
        expectDocumented(opId, res as never, `${opId} isolation`);
        expect((await allDenials()) - before, `${opId} denial rows`).toBe(1);
      }
      expect(await denials(invoiceId)).toBe(1);
    } finally {
      await setFlag('pay.convenience_fee', false);
      await setFlag('pay.convenience_fee', false, b.tenantId);
    }
  });
});
