import type { FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import type { LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { fyYear, todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';
import { freshRateWindow } from './support/rate-window';

/**
 * I5 slice 7 over HTTP and PostgreSQL (PAY-10, OQ-99, ADR-0008 A1, OQ-116, RCT-02, BR-ACC-01, BR-MNY-04, BR-MNY-06, NFR-07,
 * NFR-08): `GET /properties/{propertyId}/collections/daily` and the staff receipt number search
 * `GET /properties/{propertyId}/receipts?number=...`. A seed-shaped handover day with cash, cheques, UPI, a bank transfer and an
 * online payment from two collectors and the gateway, a payment waiting for confirmation, then a reversal and a bounce the
 * next day; the summary equals the payment rows per mode and collector and the ledger rows of each day. Every route: happy
 * path, validation, permission per role, tenant and property isolation (summary 404 with one denial row per attempt; the
 * number search an empty list), rate limit; `/me` and the public route take no number. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let gateway: FakePaymentGateway;
let credentialId: string;
let D: LocalDate;
let D1: LocalDate;
let yy: string;
const units: Record<string, string> = {};
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S7-0001';

const PAY = (p: string) => `/properties/${p}/payments`;
const DAILY = (p: string) => `/properties/${p}/collections/daily`;
const idemHeaders = () => ({ 'Idempotency-Key': newKey(h) });
const offline = (token: string, body: unknown) =>
  h.req('post', `${PAY(P)}/offline`, { token, body, headers: idemHeaders() });
const chequeStatus = (token: string, id: string, body: unknown) =>
  h.req('post', `${PAY(P)}/${id}/cheque-status`, { token, body, headers: idemHeaders() });
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const tokens: Record<string, string> = {};
const tok = (role: 'admin' | 'pm' | 'accountant' | 'frontDesk' | 'auditor' | 'consumer') => tokens[role]!;

async function signInAll() {
  admin = await freshToken(h, a.admin);
  tokens.admin = admin;
  for (const role of ['pm', 'accountant', 'frontDesk', 'auditor', 'consumer'] as const)
    tokens[role] = await freshToken(h, a[role]);
}

/** The clock reads `wall` in IST (time keeps running from there); every persona signs in again. */
async function at(wall: string) {
  h.clock.setAt(new Date(`${wall}+05:30`));
  await signInAll();
}

async function settings(patch: Record<string, unknown>) {
  const read = await h.get(`/properties/${P}/payment-settings`, admin);
  expect(read.status).toBe(200);
  const res = await h.patch(`/properties/${P}/payment-settings`, admin, { version: read.body.version, ...patch });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const cash = async (token: string, code: string, amountMinor: number, over: Record<string, unknown> = {}) => {
  const res = await offline(token, { accountId: await acct(code), mode: 'cash', amountMinor, paymentDate: D, ...over });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number; state: string; receipt: { id: string; number: string } | null };
};
const cheque = (token: string, code: string, amountMinor: number, chequeNumber: string) =>
  cash(token, code, amountMinor, { mode: 'cheque', bankName: 'Synthetic Test Bank', chequeNumber, chequeDate: D });

async function onlinePaid(code: string): Promise<string> {
  const inv = await postInvoice(h, admin, P, unitBody(units[code]!, [LINE]));
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  const order = await h.req('post', `${PAY(P)}/online/orders`, {
    token: tok('accountant'),
    body: { invoiceIds: [inv.body.id] },
    headers: idemHeaders(),
  });
  expect(order.status, JSON.stringify(order.body)).toBe(201);
  const paid = await gateway.checkout(order.body.checkout.orderId);
  const delivery = gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
  const hook = h
    .req('post', `/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`, {
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': delivery.signature!,
        'x-razorpay-event-id': delivery.eventId!,
      },
    })
    .send(Buffer.from(delivery.rawBody).toString('utf8'));
  expect((await hook).status).toBe(200);
  return order.body.paymentId as string;
}

async function reverse(paymentId: string) {
  const req = await h.req('post', `${PAY(P)}/${paymentId}/reversal-requests`, {
    token: tok('accountant'),
    body: { reason: 'Recorded against the wrong flat' },
    headers: idemHeaders(),
  });
  expect(req.status, JSON.stringify(req.body)).toBe(201);
  const pending = (req.body.reversalRequests as { id: string; state: string; version: number }[]).find(
    (r) => r.state === 'pending',
  )!;
  const ok = await h.req('post', `${PAY(P)}/${paymentId}/reversal-requests/${pending.id}/approve`, {
    token: tok('pm'),
    body: { version: pending.version },
    headers: idemHeaders(),
  });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
}

const daily = (token: string, query: Record<string, string> = {}, p = P) => h.get(DAILY(p), token, query);
const deniedBy = async (userId: string) =>
  Number(
    (
      await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND actor_user_id = $1`,
        [userId],
      )
    )[0]!.n,
  );

type Summary = {
  date: string;
  totals: Record<string, unknown>;
  byMode: { mode: string; collected: { count: number; amountMinor: number } }[];
  byCollector: { collector: { kind: string; userId: string | null; displayName: string | null } }[];
  cells: {
    mode: string;
    collector: { kind: string; userId: string | null; displayName: string | null };
    collected: { count: number; amountMinor: number };
    reversed: { count: number; amountMinor: number };
    netMinor: number;
    pending: { count: number; amountMinor: number };
  }[];
  reversals: { paymentId: string; mode: string; cause: string; amountMinor: number }[];
  pending: { paymentId: string; mode: string; amountMinor: number }[];
};

const keyOf = (mode: string, c: { kind: string; userId: string | null }) =>
  `${mode}|${c.kind === 'gateway' ? 'gateway' : (c.userId ?? '-')}`;
const cellsAs = (s: Summary, part: 'collected' | 'reversed') =>
  s.cells
    .filter((c) => c[part].count > 0)
    .map((c) => ({ k: keyOf(c.mode, c.collector), n: String(c[part].count), s: String(c[part].amountMinor) }))
    .sort((x, y) => (x.k < y.k ? -1 : 1));

const KEY = `p.mode || '|' || CASE WHEN p.channel = 'online' THEN 'gateway' ELSE coalesce(p.recorded_by::text, '-') END`;
/** Recomputed from the payment and receipt rows as the superuser, by the stated rule (the stored cancellation day, OQ-173). */
const fromPaymentRows = async (date: string) => ({
  collected: await sql<{ k: string; n: string; s: string }>(
    h,
    `SELECT ${KEY} AS k, count(*)::text AS n, sum(p.amount_minor)::text AS s
       FROM receivables.payment p JOIN receivables.receipt r ON r.payment_id = p.id
      WHERE p.property_id = $1 AND r.issue_date = $2::date GROUP BY 1 ORDER BY 1`,
    [P, date],
  ),
  reversed: await sql<{ k: string; n: string; s: string }>(
    h,
    `SELECT ${KEY} AS k, count(*)::text AS n, (-sum(p.amount_minor))::text AS s
       FROM receivables.payment p JOIN receivables.receipt r ON r.payment_id = p.id
      WHERE p.property_id = $1 AND r.cancelled_on = $2::date GROUP BY 1 ORDER BY 1`,
    [P, date],
  ),
});
/** Recomputed from the ledger rows of the day (business date = posting day, ADR-0015 E), joined to their payment. */
const fromLedger = async (date: string, types: string[]) =>
  sql<{ k: string; s: string }>(
    h,
    `SELECT ${KEY} AS k, sum(l.advance_delta - l.balance_delta)::text AS s
       FROM receivables.ledger_entry l JOIN receivables.payment p ON p.id = l.ref_id AND l.ref_type = 'payment'
      WHERE l.property_id = $1 AND l.business_date = $2::date AND l.entry_type = ANY($3::text[]) GROUP BY 1 ORDER BY 1`,
    [P, date, types],
  );

beforeAll(async () => {
  h = await startHarness();
  // Two days before the real IST day, 09:00 IST, so the next day is never in the future.
  const real = new Date();
  real.setUTCDate(real.getUTCDate() - 2);
  h.clock.setAt(real);
  D = todayIst(h);
  const next = new Date(`${D}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  D1 = next.toISOString().slice(0, 10) as LocalDate;
  h.clock.setAt(new Date(`${D}T09:00:00+05:30`));
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  P = a.p1;
  await signInAll();
  gateway = h.built.paymentGateway as FakePaymentGateway;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower H' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['H-1', 'H-2', 'H-3', 'H-4', 'H-5'].map((c) => `${c},Flat,Tower H,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entity = await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Seven Collections Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entity.id as string}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHS70001', keySecret: 'SYNTH-KEY-SECRET-S7-0001', webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  for (const code of ['H-1', 'H-2', 'H-3', 'H-4', 'H-5'])
    await expectStatus(await postInvoice(h, admin, P, unitBody(units[code]!, [LINE])), 201);
  const year = fyYear(D, 4);
  yy = `${String(year % 100).padStart(2, '0')}${String((year + 1) % 100).padStart(2, '0')}`;
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('PAY-10 GET /properties/{propertyId}/collections/daily: a seed-shaped handover day', () => {
  let day: Summary;
  let next: Summary;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await at(`${D}T10:00:00`);
    ids.cashA = (await cash(tok('accountant'), 'H-1', 50_000)).id;
    ids.upiA = (await cash(tok('accountant'), 'H-1', 30_000, { mode: 'upi', reference: 'UPI-S7-0001' })).id;
    ids.bankA = (await cash(tok('accountant'), 'H-2', 20_000, { mode: 'bank_transfer', reference: 'NEFT-S7-0001' })).id;
    ids.cashF = (await cash(tok('frontDesk'), 'H-1', 25_000)).id;
    ids.bigCashF = (await cash(tok('frontDesk'), 'H-1', 2_500_000)).id;
    // The cheque that bounces tomorrow takes effect at received (credit on receipt on); the other clears today with it off.
    await settings({ creditOnReceipt: true });
    const bouncing = await cheque(tok('accountant'), 'H-2', 40_000, '700001');
    ids.chequeBounce = bouncing.id;
    await settings({ creditOnReceipt: false });
    const clearing = await cheque(tok('accountant'), 'H-3', 35_000, '700002');
    ids.chequeClear = clearing.id;
    const dep = await chequeStatus(tok('accountant'), clearing.id, {
      version: clearing.version,
      status: 'deposited',
      date: D,
    });
    expect(dep.status, JSON.stringify(dep.body)).toBe(200);
    const clr = await chequeStatus(tok('accountant'), clearing.id, {
      version: dep.body.version,
      status: 'cleared',
      date: D,
    });
    expect(clr.status, JSON.stringify(clr.body)).toBe(200);
    ids.online = await onlinePaid('H-4');
    const d = await daily(tok('accountant'), { date: D });
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    day = d.body as Summary;

    await at(`${D1}T11:00:00`);
    await reverse(ids.bankA);
    const fresh = (await h.get(`${PAY(P)}/${ids.chequeBounce}`, admin)).body as { version: number };
    const dep2 = await chequeStatus(tok('accountant'), ids.chequeBounce, {
      version: fresh.version,
      status: 'deposited',
      date: D1,
    });
    expect(dep2.status, JSON.stringify(dep2.body)).toBe(200);
    const bnc = await chequeStatus(tok('accountant'), ids.chequeBounce, {
      version: dep2.body.version,
      status: 'bounced',
      date: D1,
      reason: 'Funds insufficient',
    });
    expect(bnc.status, JSON.stringify(bnc.body)).toBe(200);
    const n = await daily(tok('accountant'), { date: D1 });
    expect(n.status, JSON.stringify(n.body)).toBe(200);
    next = n.body as Summary;
  }, 600_000);

  it('PAY-10: the day by mode: cash, cheque, UPI, bank transfer and online collected; the waiting cash apart and never in a total', async () => {
    expectShape('DailyCollections', day as unknown as Record<string, unknown>, 'day');
    expect(day).toMatchObject({ propertyId: P, date: D, timezone: 'Asia/Kolkata', currency: 'INR' });
    expect(day.totals).toEqual({
      collected: { count: 7, amountMinor: 50_000 + 30_000 + 20_000 + 25_000 + 40_000 + 35_000 + 118_000 },
      // OQ-167: the two cheques received on the day, inside collected.
      subjectToRealisation: { count: 2, amountMinor: 75_000 },
      reversed: { count: 0, amountMinor: 0 },
      netMinor: 318_000,
      pending: { count: 1, amountMinor: 2_500_000 },
    });
    const m = (mode: string) => day.byMode.find((x) => x.mode === mode)!.collected;
    expect(day.byMode.map((x) => x.mode)).toEqual(['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online']);
    expect(m('cash')).toEqual({ count: 2, amountMinor: 75_000 });
    expect(m('cheque')).toEqual({ count: 2, amountMinor: 75_000 });
    expect(m('upi')).toEqual({ count: 1, amountMinor: 30_000 });
    expect(m('bank_transfer')).toEqual({ count: 1, amountMinor: 20_000 });
    expect(m('demand_draft')).toEqual({ count: 0, amountMinor: 0 });
    expect(m('online')).toEqual({ count: 1, amountMinor: 118_000 });
    expect(day.pending).toEqual([
      {
        paymentId: ids.bigCashF,
        mode: 'cash',
        collector: { kind: 'staff', userId: a.frontDesk.userId, displayName: expect.any(String) },
        amountMinor: 2_500_000,
      },
    ]);
  });

  it('PAY-10: by collector: the accountant, the front desk (user id and display name) and the gateway bucket with no user', async () => {
    const kinds = day.byCollector.map((c) => [c.collector.kind, c.collector.userId]);
    const staff = [a.accountant.userId, a.frontDesk.userId].sort();
    expect(kinds).toEqual([
      ['staff', staff[0]],
      ['staff', staff[1]],
      ['gateway', null],
    ]);
    for (const c of day.byCollector)
      if (c.collector.kind === 'staff') expect(c.collector.displayName).toBe('Test User');
      else expect(c.collector).toEqual({ kind: 'gateway', userId: null, displayName: null });
    // No personal data beyond staff display names: no payer, unit, member, receipt or invoice number.
    const text = JSON.stringify(day);
    expect(text).not.toMatch(/RCT\/|INV\//);
    expect(text).not.toContain(a.accountant.email);
  });

  it('PAY-10: the next day shows the reversal and the bounce as separate negative lines; the first day is unchanged', async () => {
    // OQ-169: the front desk's big cash, never decided, is still waiting at the next day's end.
    expect(next.totals).toEqual({
      collected: { count: 0, amountMinor: 0 },
      subjectToRealisation: { count: 0, amountMinor: 0 },
      reversed: { count: 2, amountMinor: -60_000 },
      netMinor: -60_000,
      pending: { count: 1, amountMinor: 2_500_000 },
    });
    expect(next.reversals.map((l) => [l.paymentId, l.mode, l.cause, l.amountMinor]).sort()).toEqual(
      [
        [ids.bankA, 'bank_transfer', 'payment_reversed', -20_000],
        [ids.chequeBounce, 'cheque', 'cheque_bounced', -40_000],
      ].sort(),
    );
    const again = await daily(tok('accountant'), { date: D });
    expect(again.status).toBe(200);
    expect(again.body.totals).toEqual(day.totals);
    expect(again.body.cells).toEqual(day.cells);
  });

  it('PAY-10 (slice row): totals equal the payment rows per mode and collector, and the ledger rows of each day', async () => {
    for (const [date, s] of [
      [D, day],
      [D1, next],
    ] as const) {
      const rows = await fromPaymentRows(date);
      expect(cellsAs(s, 'collected'), `${date}: collected = payment rows`).toEqual(rows.collected);
      expect(cellsAs(s, 'reversed'), `${date}: reversed = payment rows`).toEqual(rows.reversed);
      const strip = (xs: { k: string; s: string }[]) => xs.map(({ k, s: x }) => ({ k, s: x }));
      expect(strip(cellsAs(s, 'collected')), `${date}: collected = ledger`).toEqual(
        await fromLedger(date, ['payment_received', 'allocation_cleared']),
      );
      expect(strip(cellsAs(s, 'reversed')), `${date}: reversed = ledger`).toEqual(
        await fromLedger(date, ['payment_reversed', 'cheque_bounced']),
      );
      const sum = (xs: { s: string }[]) => xs.reduce((t, x) => t + Number(x.s), 0);
      expect(s.totals.collected).toEqual({
        count: rows.collected.reduce((t, x) => t + Number(x.n), 0),
        amountMinor: sum(rows.collected),
      });
    }
    // BR-MNY-04: the caches still equal the ledger after the day's postings.
    const off = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.billable_account x
        WHERE x.property_id = $1 AND (
          x.balance_minor <> (SELECT coalesce(sum(l.balance_delta), 0) FROM receivables.ledger_entry l WHERE l.account_id = x.id)
          OR x.advance_balance_minor <>
            (SELECT coalesce(sum(l.advance_delta), 0) FROM receivables.ledger_entry l WHERE l.account_id = x.id))`,
      [P],
    );
    expect(off[0]!.n).toBe('0');
  });

  it('BR-MNY-06: without a date the summary is of today in the property time zone', async () => {
    const res = await daily(tok('auditor'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.date).toBe(todayIst(h));
    expect(res.body.date).toBe(D1);
  });

  it('PAY-10: an empty day answers zeros in every mode and no collector', async () => {
    const res = await daily(tok('pm'), { date: '2026-01-05' });
    expect(res.status).toBe(200);
    expect(res.body.totals.netMinor).toBe(0);
    expect(res.body.byMode).toHaveLength(6);
    expect(res.body.byCollector).toEqual([]);
    expect(res.body.cells).toEqual([]);
  });
});

describe('PAY-10 / BR-ACC-01 the summary: validation, permission, isolation and rate limit', () => {
  it('PAY-10: a malformed or impossible date and an unknown query are 400 VALIDATION_FAILED', async () => {
    const queries: Record<string, string>[] = [
      { date: '2026-02-30' },
      { date: '27-11-2026' },
      { date: 'today' },
      { since: D },
      { number: 'RCT/2627/000001' },
    ];
    for (const q of queries) {
      const res = await daily(tok('accountant'), q);
      expect(res.status, JSON.stringify(q)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expectDocumented('getDailyCollections', res, JSON.stringify(q));
    }
  });

  it('OQ-168: tenant admin, property manager, accountant and auditor read the whole day; front desk its own collections; the consumer is 403', async () => {
    for (const role of ['admin', 'pm', 'accountant', 'auditor'] as const) {
      const res = await daily(tok(role), { date: D });
      expect(res.status, role).toBe(200);
      expectDocumented('getDailyCollections', res, role);
      expect(res.body.byCollector.length, role).toBe(3);
    }
    const fd = await daily(tok('frontDesk'), { date: D });
    expect(fd.status, JSON.stringify(fd.body)).toBe(200);
    expectDocumented('getDailyCollections', fd, 'front desk');
    const consumer = await daily(tok('consumer'), { date: D });
    expect(consumer.status).toBe(403);
    expect(consumer.body.error.code).toBe('FORBIDDEN');
    expectDocumented('getDailyCollections', consumer, 'consumer');
    expect((await h.get(DAILY(P), null)).status).toBe(401);
  });

  it("OQ-168: front desk sees only its own collector bucket: its cash and its waiting cash; no other collector's figures, lines or the gateway", async () => {
    const own = { kind: 'staff', userId: a.frontDesk.userId };
    const day = (await daily(tok('frontDesk'), { date: D })).body as Summary;
    expect(day.byCollector.map((c) => ({ kind: c.collector.kind, userId: c.collector.userId }))).toEqual([own]);
    expect(day.cells.every((c) => c.collector.userId === a.frontDesk.userId)).toBe(true);
    expect(day.totals).toEqual({
      collected: { count: 1, amountMinor: 25_000 },
      subjectToRealisation: { count: 0, amountMinor: 0 },
      reversed: { count: 0, amountMinor: 0 },
      netMinor: 25_000,
      pending: { count: 1, amountMinor: 2_500_000 },
    });
    expect(day.reversals).toEqual([]);
    expect(day.pending.map((l) => l.paymentId)).toHaveLength(1);
    expect(JSON.stringify(day)).not.toContain(a.accountant.userId);
    expect(JSON.stringify(day)).not.toContain('"gateway"');
    // The next day: the accountant's reversal and bounce are not its lines; its waiting cash still is.
    const next = (await daily(tok('frontDesk'), { date: D1 })).body as Summary;
    expect(next.reversals).toEqual([]);
    expect(next.totals).toMatchObject({
      reversed: { count: 0, amountMinor: 0 },
      pending: { count: 1, amountMinor: 2_500_000 },
    });
    // Another property's front desk is 404 (audited), as for every reader.
    const fd2 = await freshToken(h, a.frontDesk2);
    expect((await daily(fd2, { date: D })).status).toBe(404);
  });

  it('BR-ACC-01 @isolation: another property and another tenant are 404, each attempt one denial row; nothing of the day is disclosed', async () => {
    const pm2 = await freshToken(h, a.pm2);
    const before = await deniedBy(a.pm2.userId);
    for (let i = 0; i < 2; i++) {
      const res = await daily(pm2, { date: D });
      expect(res.status).toBe(404);
      expectDocumented('getDailyCollections', res, 'other property');
      expect(JSON.stringify(res.body)).not.toContain('totals');
    }
    expect((await deniedBy(a.pm2.userId)) - before).toBe(2);
    const bAdmin = await freshToken(h, b.admin);
    const bBefore = await deniedBy(b.admin.userId);
    const res = await daily(bAdmin, { date: D });
    expect(res.status).toBe(404);
    expect((await deniedBy(b.admin.userId)) - bBefore).toBe(1);
    // Beta's own property answers its own (empty) day, never Alpha's figures.
    const own = await daily(bAdmin, { date: D }, b.p1);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.totals.collected.count).toBe(0);
  });

  it('NFR-07: the summary is rate limited per user: past the window it is 429 RATE_LIMITED', async () => {
    const auditor = await freshToken(h, a.auditor);
    let limited: { status: number; code: string } | null = null;
    let answered = 0;
    await freshRateWindow();
    for (let i = 0; i < 90 && !limited; i++) {
      const r = await daily(auditor, { date: D });
      if (r.status === 429) {
        limited = { status: r.status, code: r.body.error.code };
        expectDocumented('getDailyCollections', r, 'limited');
      } else {
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        answered += 1;
      }
    }
    expect(limited).toEqual({ status: 429, code: 'RATE_LIMITED' });
    expect(answered).toBeLessThanOrEqual(60);
  });
});

describe('ADR-0008 A1 / OQ-116 / RCT-02 GET /properties/{propertyId}/receipts?number=...', () => {
  let target: { id: string; number: string };

  beforeAll(async () => {
    await signInAll();
    const p = await cash(tok('accountant'), 'H-5', 12_000, { paymentDate: todayIst(h) });
    target = p.receipt!;
  });

  it('ADR-0008 A1: the exact display number with its series prefix returns that receipt only, as a cursor page by id', async () => {
    const r = await h.get(`/properties/${P}/receipts`, tok('accountant'), { number: target.number });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expectDocumented('listReceipts', r, 'number');
    expect(r.body.items.map((x: { id: string }) => x.id)).toEqual([target.id]);
    expect(r.body.pageInfo).toEqual({ nextCursor: null, hasNextPage: false });
    expect(target.number).toMatch(new RegExp(`^RCT/${yy}/\\d{6}$`));
  });

  it('ADR-0008 A1: the number combines with the other filters; a number matching nothing is an empty list', async () => {
    const account = await acct('H-5');
    const both = await h.get(`/properties/${P}/receipts`, tok('auditor'), {
      number: target.number,
      state: 'issued',
      accountId: account,
    });
    expect(both.body.items.map((x: { id: string }) => x.id)).toEqual([target.id]);
    const wrongState = await h.get(`/properties/${P}/receipts`, tok('auditor'), {
      number: target.number,
      state: 'cancelled',
    });
    expect(wrongState.status).toBe(200);
    expect(wrongState.body.items).toEqual([]);
    const none = await h.get(`/properties/${P}/receipts`, tok('auditor'), { number: `RCT/${yy}/999999` });
    expect(none.status).toBe(200);
    expect(none.body.items).toEqual([]);
    // Exact: the same sequence under another prefix matches nothing.
    const other = await h.get(`/properties/${P}/receipts`, tok('auditor'), {
      number: target.number.replace(/^RCT/, 'RCX'),
    });
    expect(other.body.items).toEqual([]);
  });

  it('ADR-0008 A1: a malformed number is 400 VALIDATION_FAILED and matches nothing', async () => {
    for (const bad of [
      'RCT-2627-000001',
      'rct/2627/000001',
      'RCT/2627/1',
      '',
      '000001',
      `${'A'.repeat(5)}/2627/000001`,
    ]) {
      const r = await h.get(`/properties/${P}/receipts`, tok('accountant'), { number: bad });
      expect(r.status, bad).toBe(400);
      expect(r.body.error.code, bad).toBe('VALIDATION_FAILED');
    }
  });

  it('OQ-170 / ADR-0008 C: the number without its series prefix finds the same receipt, and an invoice likewise; still exact', async () => {
    const short = target.number.slice(target.number.indexOf('/') + 1);
    expect(short).toMatch(new RegExp(`^${yy}/\\d{6}$`));
    const r = await h.get(`/properties/${P}/receipts`, tok('accountant'), { number: short });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expectDocumented('listReceipts', r, 'short number');
    expect(r.body.items.map((x: { id: string }) => x.id)).toEqual([target.id]);
    const near = short.replace(/\d$/, (d) => String((Number(d) + 1) % 10));
    expect((await h.get(`/properties/${P}/receipts`, tok('accountant'), { number: near })).body.items).toEqual([]);
    for (const partial of [short.slice(0, -1), short.slice(5), `${yy}/`])
      expect((await h.get(`/properties/${P}/receipts`, tok('accountant'), { number: partial })).status, partial).toBe(
        400,
      );
    const inv = await postInvoice(h, admin, P, unitBody(units['H-5']!, [LINE]));
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const invShort = (inv.body.number as string).slice((inv.body.number as string).indexOf('/') + 1);
    const found = await h.get(`/properties/${P}/invoices`, tok('accountant'), { number: invShort });
    expect(found.status, JSON.stringify(found.body)).toBe(200);
    expectDocumented('listInvoices', found, 'short number');
    expect(found.body.items.map((x: { id: string }) => x.id)).toEqual([inv.body.id]);
  });

  it('ADR-0008 A1: staff who read receipts may search (front desk included); a consumer is 403', async () => {
    for (const role of ['admin', 'pm', 'accountant', 'frontDesk', 'auditor'] as const) {
      const r = await h.get(`/properties/${P}/receipts`, tok(role), { number: target.number });
      expect(r.status, role).toBe(200);
      expect(r.body.items, role).toHaveLength(1);
    }
    const consumer = await h.get(`/properties/${P}/receipts`, tok('consumer'), { number: target.number });
    expect(consumer.status).toBe(403);
    expectDocumented('listReceipts', consumer, 'consumer');
  });

  it('ADR-0008 A1 @isolation: another tenant searching that number in its own property gets an empty list; in Alpha’s it is 404 with one denial row', async () => {
    const bAdmin = await freshToken(h, b.admin);
    const own = await h.get(`/properties/${b.p1}/receipts`, bAdmin, { number: target.number });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.items).toEqual([]);
    const before = await deniedBy(b.admin.userId);
    const theirs = await h.get(`/properties/${P}/receipts`, bAdmin, { number: target.number });
    expect(theirs.status).toBe(404);
    expectDocumented('listReceipts', theirs, 'other tenant');
    expect((await deniedBy(b.admin.userId)) - before).toBe(1);
    // Another property of the same tenant: its own list, empty for this number.
    const p2 = await h.get(`/properties/${a.p2}/receipts`, admin, { number: target.number });
    expect(p2.status).toBe(200);
    expect(p2.body.items).toEqual([]);
  });

  it('ADR-0008 A1: /me lists and the public verification take no number', async () => {
    const consumer = tok('consumer');
    for (const path of ['/me/receipts', '/me/payments']) {
      const r = await h.get(path, consumer, { propertyId: P, number: target.number });
      expect(r.status, path).toBe(400);
      expect(r.body.error.code, path).toBe('VALIDATION_FAILED');
    }
    // The public check reads only a token from its body: a number in the query finds nothing (the same bare 404).
    const pub = await h.req('post', '/public/receipts/verifications', {
      query: { number: target.number },
      body: { token: 'x'.repeat(44) },
      headers: { 'x-forwarded-for': '198.51.100.77' },
    });
    expect(pub.status).toBe(404);
    expect(JSON.stringify(pub.body)).not.toContain(target.number);
  });

  it('ADR-0008 A1 / NFR-07: the number search is rate limited per user: past the window it is 429 RATE_LIMITED', async () => {
    const pm = await freshToken(h, a.pm);
    let limited: { status: number; code: string } | null = null;
    let answered = 0;
    await freshRateWindow();
    for (let i = 0; i < 80 && !limited; i++) {
      const r = await h.get(`/properties/${P}/receipts`, pm, { number: target.number });
      if (r.status === 429) {
        limited = { status: r.status, code: r.body.error.code };
        expectDocumented('listReceipts', r, 'limited');
      } else {
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        answered += 1;
      }
    }
    expect(limited).toEqual({ status: 429, code: 'RATE_LIMITED' });
    expect(answered).toBeLessThanOrEqual(30);
    // The plain list is not limited.
    expect((await h.get(`/properties/${P}/receipts`, pm)).status).toBe(200);
  });
});
