import type { FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import type { LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';
import { freshRateWindow } from './support/rate-window';

/**
 * I5 slice 7 fix pass over HTTP and PostgreSQL (PAY-10, OQ-167 to OQ-173, ADR-0008 A1 and C, NFR-07; contract-tester gaps 1 to
 * 7): payments across several days (a pending payment confirmed and one rejected the next day, a late capture and a
 * failed-then-captured online payment counted on their capture day, a credit-off cheque received then bounced, a back-dated
 * bounce on its posting day, a reversal approved a moment before midnight, a property time zone change after posting), the
 * date validation extras, and the number search: without its prefix, paged, given twice, the budget shared by the invoice
 * and the receipt search and scoped per tenant and user. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let gateway: FakePaymentGateway;
let credentialId: string;
const units: Record<string, string> = {};
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S7F-0001';
const tokens: Record<string, string> = {};
const tok = (r: string) => tokens[r]!;

const addDays = (d: string, n: number) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10) as LocalDate;
};
let R: LocalDate;
let D0: LocalDate;
let D1: LocalDate;
let D2: LocalDate;
let D3: LocalDate;

const PAY = (p: string) => `/properties/${p}/payments`;
const DAILY = (p: string) => `/properties/${p}/collections/daily`;
const idem = () => ({ 'Idempotency-Key': newKey(h) });
async function signInAll() {
  admin = await freshToken(h, a.admin);
  tokens.admin = admin;
  for (const role of ['pm', 'accountant', 'frontDesk', 'auditor', 'consumer'] as const)
    tokens[role] = await freshToken(h, a[role]);
}
async function at(wall: string) {
  h.clock.setAt(new Date(`${wall}+05:30`));
  await signInAll();
}
const acct = async (p: string, unit: string) => (await accountOf(h, p, unit))!.id;
async function settings(patch: Record<string, unknown>) {
  const read = await h.get(`/properties/${P}/payment-settings`, admin);
  const res = await h.patch(`/properties/${P}/payment-settings`, admin, { version: read.body.version, ...patch });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const offline = async (token: string, code: string, amountMinor: number, over: Record<string, unknown> = {}) => {
  const res = await h.req('post', `${PAY(P)}/offline`, {
    token,
    body: { accountId: await acct(P, units[code]!), mode: 'cash', amountMinor, paymentDate: todayIst(h), ...over },
    headers: idem(),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number; state: string; receipt: { id: string; number: string } | null };
};
const cheque = (token: string, code: string, amountMinor: number, no: string) =>
  offline(token, code, amountMinor, {
    mode: 'cheque',
    bankName: 'Synthetic Test Bank',
    chequeNumber: no,
    chequeDate: todayIst(h),
  });
const chequeStatus = async (id: string, status: string, date: string, extra: Record<string, unknown> = {}) => {
  const cur = (await h.get(`${PAY(P)}/${id}`, admin)).body as { version: number };
  const r = await h.req('post', `${PAY(P)}/${id}/cheque-status`, {
    token: tok('accountant'),
    body: { version: cur.version, status, date, ...extra },
    headers: idem(),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const deliver = async (eventType: 'payment.captured' | 'payment.failed', payment: unknown) => {
  const d = gateway.webhook(eventType, payment as never, WEBHOOK_SECRET);
  const res = await h
    .req('post', `/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`, {
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': d.signature!,
        'x-razorpay-event-id': d.eventId!,
      },
    })
    .send(Buffer.from(d.rawBody).toString('utf8'));
  return res.status;
};
async function order(code: string) {
  const inv = await postInvoice(h, admin, P, unitBody(units[code]!, [LINE]));
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  const o = await h.req('post', `${PAY(P)}/online/orders`, {
    token: tok('accountant'),
    body: { invoiceIds: [inv.body.id] },
    headers: idem(),
  });
  expect(o.status, JSON.stringify(o.body)).toBe(201);
  return { orderId: o.body.checkout.orderId as string, paymentId: o.body.paymentId as string };
}
interface Amount {
  count: number;
  amountMinor: number;
}
interface Summary {
  date: string;
  timezone: string;
  totals: { collected: Amount; subjectToRealisation: Amount; reversed: Amount; netMinor: number; pending: Amount };
  reversals: { paymentId: string; mode: string; amountMinor: number; cause: string }[];
  pending: { paymentId: string; amountMinor: number }[];
  cells: unknown[];
}
const summary = async (token: string, q: Record<string, string> = {}, p = P): Promise<Summary> => {
  const r = await h.get(DAILY(p), token, q);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as Summary;
};
const ids = (xs: { paymentId: string }[]) => xs.map((x) => x.paymentId).sort();
const receiptDay = async (pid: string) =>
  (
    await sql<{ cancelled_on: string | null; issue_date: string | null }>(
      h,
      `SELECT to_char(r.cancelled_on, 'YYYY-MM-DD') AS cancelled_on, to_char(r.issue_date, 'YYYY-MM-DD') AS issue_date
         FROM receivables.receipt r WHERE r.payment_id = $1`,
      [pid],
    )
  )[0];
const ledgerDays = async (pid: string, types: string[]) =>
  (
    await sql<{ d: string }>(
      h,
      `SELECT DISTINCT to_char(business_date, 'YYYY-MM-DD') AS d FROM receivables.ledger_entry
        WHERE ref_type = 'payment' AND ref_id = $1 AND entry_type = ANY($2::text[])`,
      [pid, types],
    )
  ).map((r) => r.d);

beforeAll(async () => {
  h = await startHarness();
  R = todayIst(h);
  D0 = addDays(R, -5);
  D1 = addDays(R, -4);
  D2 = addDays(R, -3);
  D3 = addDays(R, -2);
  h.clock.setAt(new Date(`${D0}T09:00:00+05:30`));
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  P = a.p1;
  await signInAll();
  gateway = h.built.paymentGateway as FakePaymentGateway;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower F' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['F-1', 'F-2', 'F-3', 'F-4', 'F-5'].map((c) => `${c},Flat,Tower F,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entity = await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Seven Fix Trust', taxRegistration: newGstin(), bank: BANK },
      headers: idem(),
    }),
    201,
  );
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entity.id as string}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHS7F001', keySecret: 'SYNTH-KEY-SECRET-S7F-0001', webhookSecret: WEBHOOK_SECRET },
    headers: idem(),
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  for (const code of ['F-1', 'F-2', 'F-3', 'F-4', 'F-5'])
    await expectStatus(await postInvoice(h, admin, P, unitBody(units[code]!, [LINE])), 201);
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('PAY-10 fix: a payment across several days', () => {
  const p: Record<string, string> = {};
  const s: Record<string, Summary> = {};

  beforeAll(async () => {
    await at(`${D0}T10:00:00`);
    p.pendA = (await offline(tok('frontDesk'), 'F-1', 2_500_000)).id;
    p.pendB = (await offline(tok('frontDesk'), 'F-2', 2_600_000)).id;
    const late = await order('F-3');
    p.late = late.paymentId;
    const lateCheckout = await gateway.checkout(late.orderId);
    const fail = await order('F-4');
    p.fail = fail.paymentId;
    const failed = await gateway.checkout(fail.orderId, { status: 'failed' });
    expect(await deliver('payment.failed', failed.payment)).toBe(200);
    await settings({ creditOnReceipt: false });
    p.chqOff = (await cheque(tok('accountant'), 'F-5', 40_000, '900001')).id;
    await settings({ creditOnReceipt: true });
    p.chqBack = (await cheque(tok('accountant'), 'F-2', 30_000, '900002')).id;
    p.cashMid = (await offline(tok('accountant'), 'F-1', 10_000)).id;
    s.d0 = await summary(tok('accountant'), { date: D0 });

    await at(`${D1}T10:00:00`);
    const pa = (await h.get(`${PAY(P)}/${p.pendA}`, admin)).body as { version: number };
    const c = await h.req('post', `${PAY(P)}/${p.pendA}/confirm`, {
      token: tok('accountant'),
      body: { version: pa.version },
      headers: idem(),
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const pb = (await h.get(`${PAY(P)}/${p.pendB}`, admin)).body as { version: number };
    const rj = await h.post(`${PAY(P)}/${p.pendB}/reject`, tok('accountant'), {
      version: pb.version,
      reason: 'Cash not handed over',
    });
    expect(rj.status, JSON.stringify(rj.body)).toBe(200);
    expect(await deliver('payment.captured', lateCheckout.payment)).toBe(200);
    const retry = await gateway.checkout(fail.orderId);
    expect(await deliver('payment.captured', retry.payment)).toBe(200);
    await chequeStatus(p.chqOff, 'deposited', D1);
    await chequeStatus(p.chqOff, 'bounced', D1, { reason: 'Funds insufficient' });
    await chequeStatus(p.chqBack, 'deposited', D1);
    s.d0AfterD1 = await summary(tok('pm'), { date: D0 });
    s.d1 = await summary(tok('pm'), { date: D1 });

    await at(`${D2}T10:00:00`);
    // A bounce step dated D1 (back-dated by staff) posts on D2.
    await chequeStatus(p.chqBack, 'bounced', D1, { reason: 'Funds insufficient' });
    s.d1AfterD2 = await summary(tok('pm'), { date: D1 });
    s.d2 = await summary(tok('pm'), { date: D2 });
  }, 600_000);

  it("OQ-169 (gap 3): a pending payment confirmed and one rejected the next day stay on the first day's list; the sheet is reproducible", () => {
    expect(ids(s.d0!.pending)).toEqual([p.pendA, p.pendB].sort());
    expect(s.d0AfterD1).toEqual(s.d0);
    // Decided on D1: neither was waiting at D1's end; the confirmed one is collected on D1.
    expect(s.d1!.pending).toEqual([]);
  });

  it('PAY-03 / ADR-0011 C (gap 5): a late capture and a failed-then-captured payment count on their capture day, never on the order day', async () => {
    expect(s.d0!.totals.collected).toEqual({ count: 3, amountMinor: 80_000 });
    expect(s.d1!.totals.collected).toEqual({ count: 3, amountMinor: 2_500_000 + 118_000 + 118_000 });
    for (const id of [p.late!, p.fail!]) {
      expect((await receiptDay(id))!.issue_date, id).toBe(D1);
      expect(await ledgerDays(id, ['payment_received']), id).toEqual([D1]);
    }
  });

  it('OQ-167 (gap 4): a credit-off cheque received on D0 counts there subject to realisation; its bounce on D1 is a negative line with no ledger row', async () => {
    expect(s.d0!.totals.subjectToRealisation).toEqual({ count: 2, amountMinor: 70_000 });
    expect(s.d1!.reversals.map((l) => [l.paymentId, l.cause, l.amountMinor])).toEqual([
      [p.chqOff, 'cheque_bounced', -40_000],
    ]);
    expect(await ledgerDays(p.chqOff!, ['payment_received', 'cheque_bounced'])).toEqual([]);
    expect((await receiptDay(p.chqOff!))!.cancelled_on).toBe(D1);
    // The received day is unchanged by the bounce.
    expect(s.d0AfterD1!.totals.subjectToRealisation).toEqual({ count: 2, amountMinor: 70_000 });
  });

  it('OQ-173: a bounce step back-dated to D1 but posted on D2 is a line of D2 (its ledger day); D1 is unchanged', async () => {
    expect(ids(s.d1AfterD2!.reversals)).toEqual([p.chqOff]);
    expect(ids(s.d2!.reversals)).toEqual([p.chqBack]);
    expect(await ledgerDays(p.chqBack!, ['cheque_bounced'])).toEqual([D2]);
    expect((await receiptDay(p.chqBack!))!.cancelled_on).toBe(D2);
  });

  it('OQ-173 (gap 1): a reversal approved a moment before midnight is a line of its ledger day, stored on the receipt', async () => {
    for (const ms of ['900', '990', '999']) {
      await at(`${D2}T23:50:00`);
      const pid = (await offline(tok('accountant'), 'F-3', 1_000)).id;
      const req = await h.req('post', `${PAY(P)}/${pid}/reversal-requests`, {
        token: tok('accountant'),
        body: { reason: 'Recorded against the wrong flat' },
        headers: idem(),
      });
      expect(req.status, JSON.stringify(req.body)).toBe(201);
      const pending = (req.body.reversalRequests as { id: string; state: string; version: number }[]).find(
        (r) => r.state === 'pending',
      )!;
      h.clock.setAt(new Date(`${D2}T23:59:59.${ms}+05:30`));
      const ok = await h.req('post', `${PAY(P)}/${pid}/reversal-requests/${pending.id}/approve`, {
        token: tok('pm'),
        body: { version: pending.version },
        headers: idem(),
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const [day] = await ledgerDays(pid, ['payment_reversed']);
      expect((await receiptDay(pid))!.cancelled_on, ms).toBe(day);
      await at(`${D3}T10:00:00`);
      const other = day === D2 ? D3 : D2;
      expect(ids((await summary(tok('auditor'), { date: day! })).reversals), ms).toContain(pid);
      expect(ids((await summary(tok('auditor'), { date: other })).reversals), ms).not.toContain(pid);
    }
  });
});

describe('PAY-10 fix: validation extras (gap 6)', () => {
  it('PAY-10: leap days, the 2000 to 2999 range, impossible months, surrounding spaces, instants and signs; duplicate, bracketed and object dates', async () => {
    await at(`${D3}T11:00:00`);
    const t = tok('auditor');
    const cases: [string, number][] = [
      ['2027-02-29', 400],
      ['2028-02-29', 200],
      ['1999-12-31', 400],
      ['2000-01-01', 200],
      ['2999-12-31', 200],
      ['3000-01-01', 400],
      ['2026-13-01', 400],
      ['2026-00-10', 400],
      ['', 400],
      [' 2026-11-27', 400],
      ['2026-11-27T00:00:00Z', 400],
      ['+2026-11-27', 400],
    ];
    for (const [d, status] of cases) {
      const r = await h.get(DAILY(P), t, { date: d });
      expect(r.status, JSON.stringify(d)).toBe(status);
      expectDocumented('getDailyCollections', r, JSON.stringify(d));
    }
    for (const q of [`date=${D0}&date=${D1}`, `date[]=${D0}`, `date[x]=${D0}`]) {
      const r = await h.req('get', `${DAILY(P)}?${q}`, { token: t });
      expect(r.status, q).toBe(400);
      expect(r.body.error.code, q).toBe('VALIDATION_FAILED');
    }
    const bad = await h.get('/properties/not-a-uuid/collections/daily', t, { date: D0 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    const fields = await h.get(DAILY(P), t, { date: D0, fields: 'totals' });
    expect(fields.status).toBe(200);
    expect(Object.keys(fields.body)).toEqual(['totals']);
    const full = await h.get(DAILY(P), t, { date: D0 });
    expectShape('DailyCollections', full.body, 'D0');
  });
});

describe('OQ-170 / OQ-172 the number search (gaps 2 and 7)', () => {
  let num: string;
  let receiptId: string;

  beforeAll(async () => {
    await at(`${D3}T12:00:00`);
    const p = await offline(tok('accountant'), 'F-3', 12_000);
    num = p.receipt!.number;
    receiptId = p.receipt!.id;
  });

  it('OQ-170: without its prefix, paged with limit=1 and a cursor, the search answers exactly that receipt; given twice it is 400', async () => {
    const t = tok('auditor');
    const short = num.slice(num.indexOf('/') + 1);
    const page = await h.get(`/properties/${P}/receipts`, t, { number: short, limit: '1' });
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect(page.body.items.map((x: { id: string }) => x.id)).toEqual([receiptId]);
    expect(page.body.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
    const twice = await h.req(
      'get',
      `/properties/${P}/receipts?number=${encodeURIComponent(num)}&number=${encodeURIComponent(num)}`,
      { token: t },
    );
    expect(twice.status).toBe(400);
    expect(twice.body.error.code).toBe('VALIDATION_FAILED');
    expectDocumented('listReceipts', twice, 'twice');
    for (const q of [num.toLowerCase(), ` ${num}`, `${num} `, short.slice(5)])
      expect((await h.get(`/properties/${P}/receipts`, t, { number: q })).status, q).toBe(400);
  });

  it('OQ-172: the invoice and the receipt number searches spend one budget of 30 a minute per tenant and user', async () => {
    const pm = await freshToken(h, a.pm);
    const fy = num.split('/')[1]!;
    let invoice429 = -1;
    await freshRateWindow();
    for (let i = 0; i < 40 && invoice429 < 0; i++) {
      const r = await h.get(`/properties/${P}/invoices`, pm, { number: `INV/${fy}/000001` });
      if (r.status === 429) invoice429 = i;
      else expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    expect(invoice429).toBeGreaterThan(0);
    expect(invoice429).toBeLessThanOrEqual(30);
    const receipts = await h.get(`/properties/${P}/receipts`, pm, { number: num });
    expect(receipts.status).toBe(429);
    expectDocumented('listReceipts', receipts, 'shared budget');
  });

  it('OQ-172: the budget is per tenant: the same user spent out in one tenant still searches in another', async () => {
    // Alpha's second-property front desk also holds front desk in Beta's first property (a synthetic second assignment).
    await sql(
      h,
      `INSERT INTO identity.role_assignment (id, tenant_id, user_id, role, property_id, status)
       VALUES (gen_random_uuid(), $1, $2, 'FRONT_DESK', $3, 'active')`,
      [b.tenantId, a.frontDesk2.userId, b.p1],
    );
    const signedIn = await freshToken(h, a.frontDesk2);
    const inAlpha = await switchTo(h, signedIn, { tenantId: a.tenantId, propertyId: a.p2 });
    let spent = false;
    await freshRateWindow();
    for (let i = 0; i < 40 && !spent; i++) {
      const r = await h.get(`/properties/${a.p2}/receipts`, inAlpha, { number: num });
      if (r.status === 429) spent = true;
      else expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
    expect(spent).toBe(true);
    // A context switch rotates the session: each token is used until the next switch.
    const inBeta = await switchTo(h, inAlpha, { tenantId: b.tenantId, propertyId: b.p1 });
    const beta = await h.get(`/properties/${b.p1}/receipts`, inBeta, { number: num });
    expect(beta.status, JSON.stringify(beta.body)).toBe(200);
    expect(beta.body.items).toEqual([]);
    const back = await switchTo(h, inBeta, { tenantId: a.tenantId, propertyId: a.p2 });
    expect((await h.get(`/properties/${a.p2}/receipts`, back, { number: num })).status).toBe(429);
  });
});

describe('OQ-173 a property time zone change after posting (gap 1)', () => {
  it('OQ-173: the reversal stays on its ledger day after the property moves to another time zone', async () => {
    const day = addDays(R, -1);
    await at(`${day}T08:00:00`);
    const pid = (await offline(tok('accountant'), 'F-5', 7_000)).id;
    const req = await h.req('post', `${PAY(P)}/${pid}/reversal-requests`, {
      token: tok('accountant'),
      body: { reason: 'Recorded against the wrong flat' },
      headers: idem(),
    });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    const pr = (req.body.reversalRequests as { id: string; state: string; version: number }[]).find(
      (r) => r.state === 'pending',
    )!;
    const ok = await h.req('post', `${PAY(P)}/${pid}/reversal-requests/${pr.id}/approve`, {
      token: tok('pm'),
      body: { version: pr.version },
      headers: idem(),
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await ledgerDays(pid, ['payment_reversed'])).toEqual([day]);
    const before = await summary(tok('auditor'), { date: day });
    expect(ids(before.reversals)).toContain(pid);
    const prop = await h.get(`/properties/${P}`, admin);
    const moved = await h.patch(`/properties/${P}`, admin, {
      version: prop.body.version,
      timezone: 'America/Los_Angeles',
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    try {
      const after = await summary(tok('auditor'), { date: day });
      expect(after.timezone).toBe('America/Los_Angeles');
      expect(ids(after.reversals)).toContain(pid);
      expect(ids((await summary(tok('auditor'), { date: addDays(day, -1) })).reversals)).not.toContain(pid);
    } finally {
      const cur = await h.get(`/properties/${P}`, admin);
      await h.patch(`/properties/${P}`, admin, { version: cur.body.version, timezone: 'Asia/Kolkata' });
    }
  });
});
