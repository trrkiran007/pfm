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
 * I5 slice 9 over HTTP (PAY-09, PAY-10, PAY-11, RCT-07, Q-12, OQ-08, OQ-99, OQ-161, BR-ACC-01, BR-ACC-02, BR-MNY-04, NFR-08,
 * NFR-13, API-04, API-07): every P1 route with its flag on (happy path, validation, permission, tenant and property isolation
 * with a denial row) and off (404 FEATURE_DISABLED, and the P0 paths exactly as before). Flags are switched per tenant through
 * the platform console. Synthetic data and the fake gateway only.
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
const KEY_SECRET = 'SYNTH-KEY-SECRET-S9-0001';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S9-0001';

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
async function capture(orderId: string) {
  const paid = await gateway.checkout(orderId);
  const hook = await webhook(gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET));
  expect(hook.status, JSON.stringify(hook.body)).toBe(200);
  return paid.payment;
}
async function freshInvoice(code = 'N-1'): Promise<string> {
  const res = await postInvoice(h, admin, P, unitBody(units[code]!, [LINE]));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
const FEES = (p = P) => `/properties/${p}/payment-settings/convenience-fees`;
async function setCardFee(rule = { bearer: 'payer', fixedMinor: 0, percentBp: 200 }) {
  const current = await h.get(FEES(), admin);
  expect(current.status, JSON.stringify(current.body)).toBe(200);
  const res = await h.patch(FEES(), admin, { version: current.body.version, rules: { card: rule } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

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
}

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
  await node(h, P, admin, { name: 'Tower N' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['N-1', 'N-2'].map((c) => `${c},Flat,Tower N,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entity = await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Nine Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  entityId = entity.id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHS90001', keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const members = [header, `Slice Nine Resident,+919800000991,,en,,N-1,owner,2026-01-01,,yes`].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, members)).status).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, '+919800000991', { displayName: 'Slice Nine Resident' });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  resident = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
  // I5 slice 9 fix (owner ruling R1): the fee flag is off at platform level, so the fee tests switch it on for this tenant.
  await setFlag('pay.convenience_fee', true);
  // R6: a lag of 0 days, so a capture of today is expected in a report of today's settlement day (as these tests were written).
  const lag = await h.get(`/properties/${P}/payment-settings/settlement-lag`, admin);
  expect(lag.status, JSON.stringify(lag.body)).toBe(200);
  const zero = await h.patch(`/properties/${P}/payment-settings/settlement-lag`, admin, {
    version: lag.body.version,
    settlementLagDays: 0,
  });
  expect(zero.status, JSON.stringify(zero.body)).toBe(200);
}, 600_000);

afterAll(async () => {
  await h?.close();
});

// ---------------------------------------------------------------------------------------------------------------------------

describe('PAY-09 convenience fee over HTTP (flag pay.convenience_fee)', () => {
  it('PAY-09: the rules read at the shared version; only tenant admin and property manager change them; a stale version is 409', async () => {
    const read = await h.get(FEES(), tok(a.auditor));
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expectDocumented('getConvenienceFees', read, 'read');
    expectShape('ConvenienceFees', read.body, 'read');
    expect(read.body.rules.card).toEqual({ bearer: 'property', fixedMinor: 0, percentBp: 0 });
    const fd = await h.get(FEES(), tok(a.frontDesk));
    expect(fd.status).toBe(403);
    expectDocumented('getConvenienceFees', fd, 'front desk');
    const acct = await h.patch(FEES(), tok(a.accountant), {
      version: read.body.version,
      rules: { upi: { bearer: 'payer', fixedMinor: 1, percentBp: 0 } },
    });
    expect(acct.status).toBe(403);
    const bad = await h.patch(FEES(), admin, {
      version: read.body.version,
      rules: { card: { bearer: 'payer', fixedMinor: 0, percentBp: 10001 } },
    });
    expect(bad.status).toBe(400);
    expectDocumented('updateConvenienceFees', bad, 'bad');
    const pmToken = tok(a.pm);
    const changed = await h.patch(FEES(), pmToken, {
      version: read.body.version,
      rules: { netbanking: { bearer: 'property', fixedMinor: 0, percentBp: 0 } },
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.version).toBe(read.body.version + 1);
    const stale = await h.patch(FEES(), admin, {
      version: read.body.version,
      rules: { card: { bearer: 'payer', fixedMinor: 0, percentBp: 1 } },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expectDocumented('updateConvenienceFees', stale, 'stale');
    // OQ-110: the payment settings share the version, so their stale write is refused too.
    const settings = await h.patch(`/properties/${P}/payment-settings`, admin, {
      version: read.body.version,
      creditOnReceipt: false,
    });
    expect(settings.status).toBe(409);
    expect((await h.get(`/properties/${P}/payment-settings`, admin)).body.version).toBe(changed.body.version);
  });

  it('OQ-08: an order by card adds the fee to the gateway order as its own line; the capture settles the invoice with the amount only', async () => {
    await setCardFee();
    const inv = await freshInvoice();
    const missing = await order(admin, { invoiceIds: [inv] });
    expect(missing.status).toBe(400);
    expectDocumented('createOnlinePaymentOrder', missing, 'no method');
    const res = await order(admin, { invoiceIds: [inv], method: 'card' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expectShape('OnlinePayment', res.body, 'order');
    expect(res.body.amountMinor).toBe(118_000);
    expect(gateway.orders.get(res.body.checkout.orderId)?.amountMinor).toBe(120_360n);
    await capture(res.body.checkout.orderId);
    const inv2 = await h.get(`/properties/${P}/invoices/${inv}`, admin);
    expect(inv2.body.status).toBe('paid');
    const detail = await h.get(`/properties/${P}/payments/${res.body.paymentId}`, admin);
    expect(detail.status).toBe(200);
    expect(detail.body.gateway).toMatchObject({
      convenienceFee: { method: 'card', amountMinor: 2360 },
      orderAmountMinor: 120_360,
    });
    expect(await accountOf(h, P, units['N-1']!)).toMatchObject({ balance: '0', advance: '0' });
    await expectBooks('fee capture');
    const day = await h.get(`/properties/${P}/collections/daily/convenience-fees`, tok(a.accountant), {
      date: todayIst(h),
    });
    expect(day.status, JSON.stringify(day.body)).toBe(200);
    expectDocumented('getDailyConvenienceFees', day, 'day');
    expect(day.body.convenienceFees.count).toBeGreaterThanOrEqual(1);
    const fdDay = await h.get(`/properties/${P}/collections/daily/convenience-fees`, tok(a.frontDesk));
    expect(fdDay.status).toBe(403);
  });

  it('PAY-09 / API-04 / BR-ACC-02: the consumer quote shows each method from the server; another consumer’s or tenant’s invoice is an audited 404', async () => {
    await setCardFee({ bearer: 'payer', fixedMinor: 500, percentBp: 100 });
    const inv = await freshInvoice();
    const q = await h.get(`/me/invoices/${inv}/pay-quote`, resident, { propertyId: P });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expectDocumented('getMyInvoicePayQuote', q, 'quote');
    expectShape('PayQuote', q.body, 'quote');
    expect(q.body.methodRequired).toBe(true);
    expect(q.body.methods.find((m: { method: string }) => m.method === 'card')).toEqual({
      method: 'card',
      bearer: 'payer',
      convenienceFeeMinor: 1680,
      orderAmountMinor: 119_680,
    });
    const other = await postInvoice(h, admin, P, unitBody(units['N-2']!, [LINE]));
    const denied = await h.get(`/me/invoices/${other.body.id}/pay-quote`, resident, { propertyId: P });
    expect(denied.status).toBe(404);
    expect(Number((await denialRows(h, other.body.id as string))[0]!.n)).toBeGreaterThanOrEqual(1);
    const fd = await h.get(`/me/invoices/${inv}/pay-quote`, tok(a.frontDesk), { propertyId: P });
    expect(fd.status).toBe(403);
    const bad = await h.get(`/me/invoices/${inv}/pay-quote`, resident, { propertyId: P, method: 'emi' });
    expect(bad.status).toBe(400);
    // The consumer pays by the method they chose; the order is the quoted total.
    const paid = await h.req('post', `/me/invoices/${inv}/pay`, {
      token: resident,
      body: { method: 'card' },
      query: { propertyId: P },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(gateway.orders.get(paid.body.checkout.orderId)?.amountMinor).toBe(119_680n);
  });

  it('@isolation NFR-08: another tenant’s staff and staff of another property get 404 on the fee settings, with a denial row', async () => {
    const before = Number(
      (
        await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied'`)
      )[0]!.n,
    );
    expect((await h.get(FEES(), tok(b.admin))).status).toBe(404);
    expect((await h.get(FEES(), tok(a.pm2))).status).toBe(404);
    const after = Number(
      (
        await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied'`)
      )[0]!.n,
    );
    expect(after - before).toBeGreaterThanOrEqual(2);
  });

  it('Q-12: with pay.convenience_fee off every fee route is 404 FEATURE_DISABLED and an order is the open total as before, whatever the stored rule', async () => {
    await setCardFee();
    await setFlag('pay.convenience_fee', false);
    try {
      const inv = await freshInvoice();
      for (const [id, res] of [
        ['getConvenienceFees', await h.get(FEES(), admin)],
        [
          'updateConvenienceFees',
          await h.patch(FEES(), admin, {
            version: 1,
            rules: { card: { bearer: 'property', fixedMinor: 0, percentBp: 0 } },
          }),
        ],
        ['getMyInvoicePayQuote', await h.get(`/me/invoices/${inv}/pay-quote`, resident, { propertyId: P })],
        ['getDailyConvenienceFees', await h.get(`/properties/${P}/collections/daily/convenience-fees`, admin)],
      ] as const) {
        expect(res.status, id).toBe(404);
        expect(res.body.error.code, id).toBe('FEATURE_DISABLED');
        expectDocumented(id, res, `${id} off`);
      }
      const res = await order(admin, { invoiceIds: [inv], method: 'card' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(gateway.orders.get(res.body.checkout.orderId)?.amountMinor).toBe(118_000n);
      const [p] = await sql<{ fee: string; method: string | null }>(
        h,
        `SELECT convenience_fee_minor::text AS fee, convenience_fee_method AS method FROM receivables.payment WHERE id = $1`,
        [res.body.paymentId],
      );
      expect(p).toEqual({ fee: '0', method: null });
      // The payment settings (P0) are unaffected by the flag.
      expect((await h.get(`/properties/${P}/payment-settings`, admin)).status).toBe(200);
    } finally {
      await setFlag('pay.convenience_fee', true);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------

describe('PAY-11 settlement import over HTTP (flag pay.settlement_import)', () => {
  const S = (p = P) => `/properties/${p}/settlements`;
  async function upload(text: string, token = tok(a.accountant)) {
    const u = await h.post(`${S()}/uploads`, token, {});
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    objects.objects.set(u.body.key as string, { body: new TextEncoder().encode(text), contentType: 'text/csv' });
    return u.body.key as string;
  }
  const importBody = (uploadKey: string) => ({
    uploadKey,
    collectingEntityId: entityId,
    periodFrom: todayIst(h),
    periodTo: todayIst(h),
  });

  it('PAY-11: the upload is a UUID key of this tenant and property; front desk, the auditor and the consumer may not upload', async () => {
    const u = await h.post(`${S()}/uploads`, tok(a.accountant), {});
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    expectDocumented('requestSettlementUpload', u, 'upload');
    expectShape('SettlementUpload', u.body, 'upload');
    expect(u.body.key).toMatch(new RegExp(`^receivables/${a.tenantId}/${P}/settlements/[0-9a-f-]{36}$`));
    for (const p of [a.frontDesk, a.auditor, a.consumer])
      expect((await h.post(`${S()}/uploads`, tok(p), {})).status).toBe(403);
  });

  it('PAY-11 / NFR-13: an import matches the report to the captured payments; the same file again is 200 with the first import; nothing is corrected', async () => {
    const inv = await freshInvoice();
    const o = await order(admin, { invoiceIds: [inv], method: 'upi' });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const paid = await capture(o.body.checkout.orderId);
    const text = [
      'entity_id,type,amount,fee,tax,currency',
      `${paid.paymentId},payment,${Number(paid.amountMinor)},2000,360,INR`,
      'pay_SYNTHUNKNOWN9,payment,5000,10,2,INR',
      'rfnd_SYNTH00009,refund,100,0,0,INR',
    ].join('\n');
    const before = await sql(
      h,
      `SELECT id, state, version FROM receivables.payment WHERE property_id = $1 ORDER BY id`,
      [P],
    );
    const key = await upload(text);
    const first = await h.post(`${S()}/import`, tok(a.accountant), importBody(key));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expectDocumented('importSettlementReport', first, 'import');
    expectShape('SettlementImport', first.body, 'import');
    // I5 slice 9 fix (R7): the refund line is a non-payment entry, flagged.
    expect(first.body.counts).toMatchObject({ matched: 1, unknown: 1, ignored: 0, non_payment_entry: 1 });
    expect(first.body.flagged).toBeGreaterThanOrEqual(1);
    const again = await h.post(`${S()}/import`, tok(a.pm), importBody(await upload(text)));
    expect(again.status).toBe(200);
    expectDocumented('importSettlementReport', again, 'again');
    expect(again.body).toEqual(first.body);
    expect(
      await sql(h, `SELECT id, state, version FROM receivables.payment WHERE property_id = $1 ORDER BY id`, [P]),
    ).toEqual(before);
    const lines = await h.get(`${S()}/imports/${first.body.id}/lines`, tok(a.auditor), { limit: 2 });
    expect(lines.status, JSON.stringify(lines.body)).toBe(200);
    expectDocumented('listSettlementLines', lines, 'lines');
    expect(lines.body.items).toHaveLength(2);
    expect(lines.body.pageInfo.hasNextPage).toBe(true);
    const next = await h.get(`${S()}/imports/${first.body.id}/lines`, tok(a.auditor), {
      limit: 50,
      cursor: lines.body.pageInfo.nextCursor,
    });
    expect(next.body.items[0].position).toBe(3);
    const unknown = await h.get(`${S()}/imports/${first.body.id}/lines`, tok(a.auditor), { outcome: 'unknown' });
    expect(unknown.body.items.map((l: { outcome: string }) => l.outcome)).toEqual(['unknown']);
    const one = await h.get(`${S()}/imports/${first.body.id}`, tok(a.auditor));
    expect(one.status).toBe(200);
    expectDocumented('getSettlementImport', one, 'one');
    const list = await h.get(`${S()}/imports`, tok(a.auditor));
    expect(list.status).toBe(200);
    expectDocumented('listSettlementImports', list, 'list');
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(first.body.id);
    await expectBooks('settlement');
  });

  it('PAY-11: a malformed report, a key of another property and a period too long are 400; front desk and the consumer cannot read imports', async () => {
    const bad = await h.post(
      `${S()}/import`,
      tok(a.accountant),
      importBody(await upload('entity_id,type,amount,fee,tax\npay_SYNTH1,payment,11.80,0,0')),
    );
    expect(bad.status).toBe(400);
    expectDocumented('importSettlementReport', bad, 'bad');
    expect(JSON.stringify(bad.body)).not.toContain('pay_SYNTH1');
    const otherKey = `receivables/${a.tenantId}/${a.p2}/settlements/${h.ids.next()}`;
    expect((await h.post(`${S()}/import`, tok(a.accountant), importBody(otherKey))).status).toBe(400);
    const long = await h.post(`${S()}/import`, tok(a.accountant), {
      ...importBody(await upload('entity_id,type,amount,fee,tax\n')),
      periodFrom: '2026-01-01',
      periodTo: '2026-03-01',
    });
    expect(long.status).toBe(400);
    for (const p of [a.frontDesk, a.consumer]) expect((await h.get(`${S()}/imports`, tok(p))).status).toBe(403);
    expect((await h.post(`${S()}/import`, tok(a.auditor), importBody(otherKey))).status).toBe(403);
  });

  it('@isolation NFR-08: another tenant’s and another property’s staff get an audited 404 on an import', async () => {
    const imp = await h.post(
      `${S()}/import`,
      tok(a.accountant),
      importBody(await upload('entity_id,type,amount,fee,tax\n')),
    );
    expect([200, 201]).toContain(imp.status);
    const id = imp.body.id as string;
    const otherTenant = await h.get(`/properties/${b.p1}/settlements/imports/${id}`, tok(b.admin));
    expect(otherTenant.status).toBe(404);
    expectDocumented('getSettlementImport', otherTenant, 'other tenant');
    expect((await h.get(`/properties/${b.p1}/settlements/imports/${id}/lines`, tok(b.admin))).status).toBe(404);
    expect((await h.get(`${S()}/imports/${id}`, tok(b.admin))).status).toBe(404);
    expect((await h.get(`${S()}/imports/${id}`, tok(a.pm2))).status).toBe(404);
    expect(Number((await denialRows(h, id))[0]!.n)).toBeGreaterThanOrEqual(2);
    const bList = await h.get(`/properties/${b.p1}/settlements/imports`, tok(b.admin));
    expect(bList.body.items.map((i: { id: string }) => i.id)).not.toContain(id);
  });

  it('Q-12: with pay.settlement_import off every settlement route is 404 FEATURE_DISABLED', async () => {
    await setFlag('pay.settlement_import', false);
    try {
      const id = h.ids.next();
      for (const [opId, res] of [
        ['requestSettlementUpload', await h.post(`${S()}/uploads`, tok(a.accountant), {})],
        [
          'importSettlementReport',
          await h.post(
            `${S()}/import`,
            tok(a.accountant),
            importBody(`receivables/${a.tenantId}/${P}/settlements/${id}`),
          ),
        ],
        ['listSettlementImports', await h.get(`${S()}/imports`, tok(a.accountant))],
        ['getSettlementImport', await h.get(`${S()}/imports/${id}`, tok(a.accountant))],
        ['listSettlementLines', await h.get(`${S()}/imports/${id}/lines`, tok(a.accountant))],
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

// ---------------------------------------------------------------------------------------------------------------------------

describe('RCT-07 receipt re-print and re-send over HTTP (flag rct.duplicate_reprint)', () => {
  const R = (receiptId: string, p = P) => `/properties/${p}/receipts/${receiptId}`;
  async function cashReceipt(): Promise<string> {
    await freshInvoice('N-1');
    const account = (await accountOf(h, P, units['N-1']!))!.id;
    const res = await h.req('post', `/properties/${P}/payments/offline`, {
      token: tok(a.accountant),
      body: { accountId: account, mode: 'cash', amountMinor: 118_000, paymentDate: todayIst(h) },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.receipt.id as string;
  }

  it('RCT-07 / OQ-161: a re-print waits for the first render (409), then a "Duplicate" copy is rendered under its own link; never a new number', async () => {
    const receiptId = await cashReceipt();
    const early = await h.post(`${R(receiptId)}/reprints`, tok(a.accountant), {});
    expect(early.status).toBe(409);
    expect(early.body.error.details).toEqual([{ reason: 'pdf_not_rendered' }]);
    expectDocumented('requestReceiptReprint', early, 'early');
    await receipts.renderAll(P);
    const numberBefore = (await h.get(R(receiptId), admin)).body.number;
    const copy = await h.post(`${R(receiptId)}/reprints`, tok(a.frontDesk), {});
    expect(copy.status, JSON.stringify(copy.body)).toBe(202);
    expectDocumented('requestReceiptReprint', copy, 'copy');
    expectShape('ReceiptReprint', copy.body, 'copy');
    expect(copy.body).toMatchObject({ receiptId, kind: 'print', state: 'requested' });
    const pending = await h.get(`${R(receiptId)}/reprints/${copy.body.id}/pdf`, tok(a.accountant));
    expect(pending.status).toBe(409);
    expectDocumented('getReceiptReprintPdfLink', pending, 'pending');
    expect(await receipts.renderCopies(P)).toEqual(['rendered']);
    expect(receipts.marksOf(receiptId)).toEqual([null, 'Duplicate']);
    const link = await h.get(`${R(receiptId)}/reprints/${copy.body.id}/pdf`, tok(a.accountant));
    expect(link.status, JSON.stringify(link.body)).toBe(200);
    expectDocumented('getReceiptReprintPdfLink', link, 'link');
    expect(link.body.url).toContain(`/receipts/${receiptId}/`);
    expect(link.body.url).not.toContain(numberBefore);
    const list = await h.get(`${R(receiptId)}/reprints`, tok(a.auditor));
    expect(list.status).toBe(200);
    expectDocumented('listReceiptReprints', list, 'list');
    expect(list.body.items.map((i: { id: string; state: string }) => [i.id, i.state])).toEqual([
      [copy.body.id, 'rendered'],
    ]);
    expect((await h.get(R(receiptId), admin)).body.number).toBe(numberBefore);
    const audit = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'receivables.receipt.reprinted' AND entity_id = $1`,
      [receiptId],
    );
    expect(audit[0]!.n).toBe('1');
  });

  it('RCT-07 / RCT-05: a re-send is a duplicate copy delivered to the payer through Communications; the consumer’s own re-download is unchanged', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    await receipts.deliverAll(P);
    const sent = await h.post(`${R(receiptId)}/resend`, tok(a.accountant), {});
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    expectDocumented('resendReceipt', sent, 'resend');
    expect(sent.body.kind).toBe('resend');
    await receipts.renderCopies(P);
    // R25 M1 (A15): what Communications decided for this receipt replaces the notification port fake's deliveries.
    const duplicates = () =>
      receipts.deliveriesOf(a.tenantId, receiptId).filter((d) => d.templateKey === 'receivables.receipt.duplicate');
    const before = duplicates().length;
    await receipts.deliverCopies(P);
    const dup = duplicates();
    expect(dup.length).toBeGreaterThan(before);
    const list = await h.get(`${R(receiptId)}/reprints`, tok(a.accountant));
    expect(list.body.items[0]).toMatchObject({ kind: 'resend', state: 'rendered' });
    expect(['sent', 'skipped_no_channel']).toContain(list.body.items[0].deliveryOutcome);
    const mine = await h.get(`/me/receipts/${receiptId}/pdf`, resident, { propertyId: P });
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
  });

  it('BR-ACC-01 / @isolation NFR-08: the consumer may not copy; another tenant and another property get an audited 404', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    expect((await h.post(`${R(receiptId)}/reprints`, resident, {})).status).toBe(403);
    const other = await h.post(`${R(receiptId, b.p1)}/reprints`, tok(b.admin), {});
    expect(other.status).toBe(404);
    expectDocumented('requestReceiptReprint', other, 'other tenant');
    expect((await h.post(`${R(receiptId)}/resend`, tok(a.pm2), {})).status).toBe(404);
    expect((await h.get(`${R(receiptId)}/reprints`, tok(b.admin))).status).toBe(404);
    expect(Number((await denialRows(h, receiptId))[0]!.n)).toBeGreaterThanOrEqual(3);
  });

  it('Q-12: with rct.duplicate_reprint off the copy routes are 404 FEATURE_DISABLED; the receipt PDF and /me are as before', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    await setFlag('rct.duplicate_reprint', false);
    try {
      const id = h.ids.next();
      for (const [opId, res] of [
        ['requestReceiptReprint', await h.post(`${R(receiptId)}/reprints`, tok(a.accountant), {})],
        ['resendReceipt', await h.post(`${R(receiptId)}/resend`, tok(a.accountant), {})],
        ['listReceiptReprints', await h.get(`${R(receiptId)}/reprints`, tok(a.accountant))],
        ['getReceiptReprintPdfLink', await h.get(`${R(receiptId)}/reprints/${id}/pdf`, tok(a.accountant))],
      ] as const) {
        expect(res.status, opId).toBe(404);
        expect(res.body.error.code, opId).toBe('FEATURE_DISABLED');
        expectDocumented(opId, res, `${opId} off`);
      }
      expect((await h.get(`${R(receiptId)}/pdf`, tok(a.accountant))).status).toBe(200);
      expect((await h.get(`/me/receipts/${receiptId}/pdf`, resident, { propertyId: P })).status).toBe(200);
    } finally {
      await setFlag('rct.duplicate_reprint', true);
    }
  });

  it('RCT-07 / COM-01 / BR-COM-01: a re-sent copy reaches the payer in-app once; email is skipped no_contact (the payer has no email); a redelivery adds nothing', async () => {
    const receiptId = await cashReceipt();
    await receipts.renderAll(P);
    await receipts.deliverAll(P);
    const sent = await h.post(`${R(receiptId)}/resend`, tok(a.accountant), {});
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await receipts.renderCopies(P);
    await receipts.deliverCopies(P);
    await receipts.deliverCopies(P); // a second pass of the relay is a no-op (inbox, BR-COM-02)
    const dup = receipts
      .deliveriesOf(a.tenantId, receiptId)
      .filter((d) => d.templateKey === 'receivables.receipt.duplicate');
    expect(dup.map((d) => d.channel)).toEqual(['in_app']);
    const decisions = await sql<{
      decisions: Array<{ channel: string; outcome: string; reason: string | null }>;
      reprint: string | null;
    }>(
      h,
      `SELECT decisions, data->>'reprintId' AS reprint FROM communications.notification
        WHERE tenant_id = $1 AND template_key = 'receivables.receipt.duplicate' AND data->>'receiptId' = $2`,
      [a.tenantId, receiptId],
    );
    expect(decisions).toHaveLength(1);
    // RCT-07: the request names the copy it delivers (ids only), not just the receipt.
    expect(decisions[0]!.reprint).toMatch(/^[0-9a-f-]{36}$/);
    expect(decisions[0]!.decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ channel: 'in_app', outcome: 'allowed' }),
        expect.objectContaining({ channel: 'email', outcome: 'skipped', reason: 'no_contact' }),
      ]),
    );
  });
});
