import { PaymentSucceededPayloadSchema, ReceiptIssuedPayloadSchema } from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';

/**
 * I5 slice 2 fix pass over HTTP (contract-tester D1 and coverage gaps, architect M4, OQ-122, OQ-123, OQ-125; PAY-04, PAY-06,
 * BR-PAY-06, BR-PAY-07, BR-PAY-08, RCT-02, BR-ACC-01, NFR-08, ADR-0006, ADR-0007, ADR-0008): impossible payment dates,
 * manual allocation over HTTP, every decision case, decision races, property isolation of the decisions, denial rows of the
 * list and /me routes, a property without a collecting entity, the receipt's payment date, the duplicate reference warning
 * and the emitted outbox payloads parsed against their event schemas. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
const units: Record<string, string> = {};
const CODES = ['F-1', 'F-2', 'F-3', 'F-4', 'F-5', 'F-6', 'F-7', 'F-8'];

const PAY = (p: string) => `/properties/${p}/payments`;
const offline = (token: string, body: unknown, key: string = newKey(h), p = P) =>
  h.req('post', `${PAY(p)}/offline`, { token, body, headers: { 'Idempotency-Key': key } });
const confirm = (token: string, id: string, body: unknown, key: string = newKey(h), p = P) =>
  h.req('post', `${PAY(p)}/${id}/confirm`, { token, body, headers: { 'Idempotency-Key': key } });
const reject = (token: string, id: string, body: unknown, p = P) => h.post(`${PAY(p)}/${id}/reject`, token, body);
const today = () => todayIst(h);
const daysAgo = (n: number) => {
  const d = new Date(`${today()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};
const body = (accountId: string, over: Record<string, unknown> = {}) => ({
  accountId,
  mode: 'cash',
  amountMinor: 50_000,
  paymentDate: today(),
  ...over,
});
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const openInvoicesOf = (unit: string) =>
  sql<{ id: string }>(
    h,
    `SELECT i.id FROM receivables.invoice i JOIN receivables.billable_account a ON a.id = i.account_id
      WHERE i.property_id = $1 AND a.unit_id = $2 AND i.status IN ('posted', 'partially_paid') ORDER BY i.id`,
    [P, unit],
  );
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

/** Front-desk cash above the limit (2,000,000 paise): waits for an accountant. */
async function pendingCash(code: string, over: Record<string, unknown> = {}) {
  const res = await offline(a.frontDesk.accessToken, body(await acct(code), { amountMinor: 2_500_000, ...over }));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  expect(res.body.state).toBe('pending_confirmation');
  return res.body as { id: string; version: number };
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower F' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...CODES.map((c) => `${c},Flat,Tower F,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Fix Pass Payments Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  for (const code of CODES) {
    await expectStatus(await postInvoice(h, admin, P, unitBody(units[code]!, [LINE])), 201);
    await expectStatus(await postInvoice(h, admin, P, unitBody(units[code]!, [LINE])), 201);
  }
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('F5 / contract-tester D1 impossible payment dates are 400, never 500', () => {
  it('F5: 2026-02-30, 2025-13-01 and 0001-01-01 are 400 VALIDATION_FAILED', async () => {
    const account = await acct('F-1');
    for (const paymentDate of ['2026-02-30', '2025-13-01', '0001-01-01']) {
      const res = await offline(a.accountant.accessToken, body(account, { paymentDate }));
      expect(res.status, `${paymentDate} ${JSON.stringify(res.body)}`).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expectDocumented('recordOfflinePayment', res, paymentDate);
    }
  });
});

describe('PAY-06 / OQ-114 / architect M4 manual allocation over HTTP', () => {
  it('PAY-06: a manual allocation settles the named invoice and the remainder becomes advance', async () => {
    const [, second] = await openInvoicesOf(units['F-1']!);
    const res = await offline(
      a.accountant.accessToken,
      body(await acct('F-1'), { amountMinor: 50_000, allocations: [{ invoiceId: second!.id, amountMinor: 10_000 }] }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expectDocumented('recordOfflinePayment', res, 'manual');
    expect(res.body).toMatchObject({
      allocatedMinor: 10_000,
      advanceMinor: 40_000,
      allocations: [{ invoiceId: second!.id, amountMinor: 10_000 }],
    });
  });

  it("PAY-06: more than an invoice has open, and another account's invoice, are 400 at record, posted or pending", async () => {
    const [mine] = await openInvoicesOf(units['F-2']!);
    const [theirs] = await openInvoicesOf(units['F-3']!);
    const account = await acct('F-2');
    for (const [token, amountMinor, label] of [
      [a.accountant.accessToken, 50_000, 'posted'],
      [a.frontDesk.accessToken, 2_500_000, 'pending'],
    ] as const) {
      const over = await offline(
        token,
        body(account, { amountMinor, allocations: [{ invoiceId: mine!.id, amountMinor: 118_001 }] }),
      );
      expect(over.status, `${label} over ${JSON.stringify(over.body)}`).toBe(400);
      expectDocumented('recordOfflinePayment', over, `${label} over`);
      const foreign = await offline(
        token,
        body(account, { amountMinor, allocations: [{ invoiceId: theirs!.id, amountMinor: 1_000 }] }),
      );
      expect(foreign.status, `${label} foreign ${JSON.stringify(foreign.body)}`).toBe(400);
    }
  });

  it('M4: a recorded allocation gone stale is 409 ALLOCATION_STALE at confirm; the approver confirms with oldest_due', async () => {
    const [target] = await openInvoicesOf(units['F-4']!);
    const p = await pendingCash('F-4', { allocations: [{ invoiceId: target!.id, amountMinor: 118_000 }] });
    const paid = await offline(
      a.accountant.accessToken,
      body(await acct('F-4'), { amountMinor: 118_000, allocations: [{ invoiceId: target!.id, amountMinor: 118_000 }] }),
    );
    expect(paid.status).toBe(201);
    const stale = await confirm(a.accountant.accessToken, p.id, { version: p.version });
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
    expect(stale.body.error.code).toBe('ALLOCATION_STALE');
    expectDocumented('confirmPayment', stale, 'stale allocation');
    const ok = await confirm(a.accountant.accessToken, p.id, { version: p.version, allocation: 'oldest_due' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.state).toBe('success');
  });
});

describe('OQ-07 / OQ-122 / BR-PAY-07 decisions over HTTP', () => {
  it('OQ-07: a stale version on reject is 409 VERSION_CONFLICT; the recorder rejecting is 403', async () => {
    const p = await pendingCash('F-5');
    const stale = await reject(a.accountant.accessToken, p.id, { version: p.version + 3, reason: 'No' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expectDocumented('rejectPayment', stale, 'stale');
    // The accountant records a back-dated payment and may not reject it themselves.
    const own = await offline(
      a.accountant.accessToken,
      body(await acct('F-5'), { mode: 'upi', paymentDate: daysAgo(40) }),
    );
    expect(own.body.state).toBe('pending_confirmation');
    const recorder = await reject(a.accountant.accessToken, own.body.id, { version: own.body.version, reason: 'Mine' });
    expect(recorder.status).toBe(403);
    expectDocumented('rejectPayment', recorder, 'recorder');
  });

  it('OQ-122: a property manager may not reject a cash limit (403); a tenant admin may not confirm it (403) but may reject it (200)', async () => {
    const p = await pendingCash('F-5');
    const pm = await reject(a.pm.accessToken, p.id, { version: p.version, reason: 'No' });
    expect(pm.status).toBe(403);
    expectDocumented('rejectPayment', pm, 'pm cash limit');
    const adminConfirm = await confirm(admin, p.id, { version: p.version });
    expect(adminConfirm.status).toBe(403);
    expectDocumented('confirmPayment', adminConfirm, 'admin cash limit');
    const adminReject = await reject(admin, p.id, { version: p.version, reason: 'Cash not in the drawer' });
    expect(adminReject.status, JSON.stringify(adminReject.body)).toBe(200);
    expectDocumented('rejectPayment', adminReject, 'admin rejects');
    expect(adminReject.body).toMatchObject({
      state: 'rejected',
      approvals: [{ kind: 'cash_limit', decision: 'rejected' }],
    });
  });

  it('OQ-07: naming a kind the payment does not wait for is 409 INVALID_STATE', async () => {
    const p = await pendingCash('F-5');
    const res = await confirm(a.accountant.accessToken, p.id, { version: p.version, kind: 'backdate' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
    expectDocumented('confirmPayment', res, 'kind not waiting');
  });

  it('RCT-02 @concurrency: two confirmations of one payment at once: one 200, one 409, one receipt', async () => {
    const p = await pendingCash('F-6');
    const results = await Promise.all([
      confirm(a.accountant.accessToken, p.id, { version: p.version }),
      confirm(a.accountant.accessToken, p.id, { version: p.version }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    for (const r of results) expectDocumented('confirmPayment', r, 'double confirm');
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.receipt WHERE payment_id = $1`,
      [p.id],
    );
    expect(n!.n).toBe('1');
  });

  it('OQ-07 @concurrency: a confirmation racing a rejection: exactly one wins and the state matches it', async () => {
    const p = await pendingCash('F-6');
    const [c, r] = await Promise.all([
      confirm(a.accountant.accessToken, p.id, { version: p.version }),
      reject(a.accountant.accessToken, p.id, { version: p.version, reason: 'Race' }),
    ]);
    expect([c.status, r.status].filter((s) => s === 200)).toHaveLength(1);
    const [row] = await sql<{ state: string; receipts: string }>(
      h,
      `SELECT p.state, (SELECT count(*) FROM receivables.receipt r WHERE r.payment_id = p.id)::text AS receipts
         FROM receivables.payment p WHERE p.id = $1`,
      [p.id],
    );
    expect(row).toEqual(c.status === 200 ? { state: 'success', receipts: '1' } : { state: 'rejected', receipts: '0' });
  });
});

describe('BR-ACC-01 / NFR-08 isolation and denial rows', () => {
  it('BR-ACC-01 @isolation: confirm and reject from another property are 404, each with a denial row', async () => {
    const p = await pendingCash('F-7');
    const before = Number((await denialRows(h, p.id))[0]!.n);
    for (const res of [
      await confirm(a.pm2.accessToken, p.id, { version: p.version }, newKey(h), a.p2),
      await reject(a.pm2.accessToken, p.id, { version: p.version, reason: 'No' }, a.p2),
      await confirm(admin, p.id, { version: p.version }, newKey(h), a.p2),
      await reject(admin, p.id, { version: p.version, reason: 'No' }, a.p2),
    ]) {
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    }
    expect(Number((await denialRows(h, p.id))[0]!.n) - before).toBe(4);
  });

  it('BR-ACC-01 @isolation: the list routes and /me from another tenant are 404, each with a denial row', async () => {
    const bAdmin = await freshToken(h, b.admin);
    const before = await deniedBy(b.admin.userId);
    for (const [path, op] of [
      [PAY(P), 'listPayments'],
      [`/properties/${P}/receipts`, 'listReceipts'],
    ] as const) {
      const res = await h.get(path, bAdmin);
      expect(res.status).toBe(404);
      expectDocumented(op, res, 'another tenant');
    }
    expect((await deniedBy(b.admin.userId)) - before).toBe(2);
    const consumer = await freshToken(h, b.consumer);
    const cBefore = await deniedBy(b.consumer.userId);
    for (const [path, op] of [
      ['/me/payments', 'listMyPayments'],
      ['/me/receipts', 'listMyReceipts'],
    ] as const) {
      const res = await h.get(path, consumer, { propertyId: P });
      expect(res.status).toBe(404);
      expectDocumented(op, res, 'another tenant');
    }
    expect((await deniedBy(b.consumer.userId)) - cBefore).toBe(2);
  });

  it('F10: confirm on a property with no collecting entity looks the payment up first: 404 with a denial row', async () => {
    const missing = '0196f7aa-0000-7000-8000-0000000f1000';
    const bAdmin = await freshToken(h, b.admin);
    const res = await confirm(bAdmin, missing, { version: 1 }, newKey(h), b.p1);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expectDocumented('confirmPayment', res, 'no entity');
    expect(Number((await denialRows(h, missing))[0]!.n)).toBe(1);
  });
});

describe('OQ-123 / OQ-125 / ADR-0006 what a payment shows and emits', () => {
  it('OQ-123: a receipt shows the payment date beside its issue date (the posting day)', async () => {
    const p = await offline(a.pm.accessToken, body(await acct('F-8'), { mode: 'upi', paymentDate: daysAgo(3) }));
    expect(p.status, JSON.stringify(p.body)).toBe(201);
    const receipt = await h.get(`/properties/${P}/receipts/${p.body.receipt.id}`, a.accountant.accessToken);
    expect(receipt.status).toBe(200);
    expect(receipt.body).toMatchObject({ paymentDate: daysAgo(3), issueDate: today() });
  });

  it('OQ-125: a repeated non-cash reference is recorded with a duplicateReference warning; cash is exempt', async () => {
    const account = await acct('F-8');
    const first = await offline(
      a.accountant.accessToken,
      body(account, { mode: 'upi', amountMinor: 1_000, reference: 'UTR-HTTP-1' }),
    );
    expect(first.status).toBe(201);
    expect(first.body.duplicateReference).toBeUndefined();
    const second = await offline(
      a.accountant.accessToken,
      body(account, { mode: 'upi', amountMinor: 2_000, reference: '  utr-http-1 ' }),
    );
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expectDocumented('recordOfflinePayment', second, 'duplicate reference');
    expect(second.body.duplicateReference).toEqual({ paymentIds: [first.body.id] });
    const cash = await offline(
      a.accountant.accessToken,
      body(account, { amountMinor: 1_000, reference: 'UTR-HTTP-1' }),
    );
    const cash2 = await offline(
      a.accountant.accessToken,
      body(account, { amountMinor: 1_000, reference: 'UTR-HTTP-1' }),
    );
    expect(cash.body.duplicateReference).toBeUndefined();
    expect(cash2.body.duplicateReference).toBeUndefined();
  });

  it('F10 / ADR-0006: every emitted payment.succeeded.v1 and receipt.issued.v1 payload parses against its event schema', async () => {
    const events = await sql<{ type: string; payload: unknown }>(
      h,
      `SELECT type, payload FROM receivables.outbox_event WHERE property_id = $1
          AND type IN ('receivables.payment.succeeded.v1', 'receivables.receipt.issued.v1')`,
      [P],
    );
    expect(events.length).toBeGreaterThan(4);
    for (const e of events) {
      const schema =
        e.type === 'receivables.payment.succeeded.v1' ? PaymentSucceededPayloadSchema : ReceiptIssuedPayloadSchema;
      const parsed = schema.safeParse(e.payload);
      expect(parsed.success, `${e.type} ${JSON.stringify(parsed.success ? null : parsed.error.issues)}`).toBe(true);
    }
  });
});
