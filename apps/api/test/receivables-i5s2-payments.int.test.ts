import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { fyYear, todayIst } from './support/receivables-invariants';
import { expectDocumented } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I5 slice 2 over HTTP (PAY-04, PAY-06, BR-PAY-04, BR-PAY-06, BR-PAY-07, BR-PAY-08, RCT-01, RCT-02, BR-MNY-04, BR-MNY-05,
 * BR-BIL-08, BR-ACC-01, BR-ACC-02, OQ-07, OQ-102, OQ-105, OQ-106, ADR-0007, ADR-0008): record an offline payment, confirm and
 * reject a waiting one, the staff reads of payments and receipts, and the consumer's /me reads. Every route: happy path,
 * validation, permission per role, tenant and property isolation (404 with one denial row), idempotent replay and key reuse.
 * Every answer is checked against the documented statuses and codes. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
const units: Record<string, string> = {};
let yy: string;

const PAY = (p: string) => `/properties/${p}/payments`;
const offline = (token: string | null, body: unknown, key: string | null = newKey(h), p = P) =>
  h.req('post', `${PAY(p)}/offline`, { token, body, headers: key ? { 'Idempotency-Key': key } : {} });
const confirm = (token: string, id: string, body: unknown, key: string | null = newKey(h), p = P) =>
  h.req('post', `${PAY(p)}/${id}/confirm`, { token, body, headers: key ? { 'Idempotency-Key': key } : {} });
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

/** BR-MNY-04 / BR-MNY-05 / BR-PAY-08 read back as the superuser for the property. */
async function expectBooks(property: string, label: string) {
  const accounts = await sql<{ id: string; balance: string; advance: string }>(
    h,
    `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
      WHERE property_id = $1`,
    [property],
  );
  for (const x of accounts) {
    // BR-MNY-04: the cache equals the ledger sum, and no running balance is ever negative.
    const [l] = await sql<{ b: string; a: string; neg: string }>(
      h,
      `SELECT COALESCE(sum(balance_delta), 0)::text AS b, COALESCE(sum(advance_delta), 0)::text AS a,
              count(*) FILTER (WHERE balance_after < 0 OR advance_after < 0)::text AS neg
         FROM receivables.ledger_entry WHERE account_id = $1`,
      [x.id],
    );
    expect(l!.b, `${label}: balance ${x.id}`).toBe(x.balance);
    expect(l!.a, `${label}: advance ${x.id}`).toBe(x.advance);
    expect(l!.neg, `${label}: no negative running balance ${x.id}`).toBe('0');
  }
  const series = await sql<{ n: string; mx: string | null; d: string; next: number }>(
    h,
    `SELECT count(r.id)::text AS n, max(r.sequence_no)::text AS mx, count(DISTINCT r.sequence_no)::text AS d, s.next_number AS next
       FROM receivables.number_series s LEFT JOIN receivables.receipt r ON r.number_series_id = s.id
      WHERE s.property_id = $1 AND s.series = 'receipt' GROUP BY s.id`,
    [property],
  );
  for (const s of series) {
    expect(s.d, `${label}: receipt numbers distinct`).toBe(s.n);
    expect(s.mx ?? '0', `${label}: receipt numbers gapless`).toBe(s.n);
    expect(String(s.next), `${label}: next receipt number`).toBe(String(Number(s.n) + 1));
  }
  const [bad] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM receivables.payment p WHERE p.property_id = $1 AND
       ((p.state = 'success') <> EXISTS (SELECT 1 FROM receivables.receipt r WHERE r.payment_id = p.id))`,
    [property],
  );
  expect(bad!.n, `${label}: one receipt per posted payment and none otherwise (BR-PAY-08)`).toBe('0');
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

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  // The staff personas of the world hold their roles on p1, so the fixture is built there.
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower S' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['S-1', 'S-2', 'S-3'].map((c) => `${c},Flat,Tower S,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Two Payments Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  for (const code of ['S-1', 'S-1', 'S-2', 'S-3'])
    await expectStatus(await postInvoice(h, admin, P, unitBody(units[code]!, [LINE])), 201);
  const year = fyYear(today(), 4);
  yy = `${String(year % 100).padStart(2, '0')}${String((year + 1) % 100).padStart(2, '0')}`;
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('PAY-04 / BR-PAY-04 / RCT-01 POST /properties/{propertyId}/payments/offline', () => {
  it('PAY-04 / RCT-02: an accountant records cash; it posts at once, oldest due first, with receipt RCT/YYYY/000001', async () => {
    const res = await offline(
      a.accountant.accessToken,
      body(await acct('S-1'), { amountMinor: 150_000, reference: 'CASH-001' }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expectDocumented('recordOfflinePayment', res, 'happy');
    expect(res.body).toMatchObject({
      state: 'success',
      channel: 'offline',
      mode: 'cash',
      amountMinor: 150_000,
      currency: 'INR',
      reference: 'CASH-001',
      allocatedMinor: 150_000,
      advanceMinor: 0,
      receipt: { number: `RCT/${yy}/000001`, state: 'issued' },
      approvals: [],
      approvalLimits: { cashLimitMinor: 2_000_000, backdateLimitDays: 30 },
    });
    expect(res.body.allocations.map((x: { amountMinor: number }) => x.amountMinor)).toEqual([118_000, 32_000]);
    expect(JSON.stringify(res.body)).not.toMatch(/token|hmac/i);
    await expectBooks(P, 'first payment');
  });

  it('BR-PAY-07 / OQ-105: front desk records cash within the limit (201 success) and above it (201 pending, nothing posted)', async () => {
    const within = await offline(a.frontDesk.accessToken, body(await acct('S-2'), { amountMinor: 2_000_000 }));
    expect(within.status, JSON.stringify(within.body)).toBe(201);
    expect(within.body.state).toBe('success');
    const above = await offline(a.frontDesk.accessToken, body(await acct('S-2'), { amountMinor: 2_000_001 }));
    expect(above.status, JSON.stringify(above.body)).toBe(201);
    expect(above.body).toMatchObject({
      state: 'pending_confirmation',
      receipt: null,
      allocations: [],
      approvals: [{ kind: 'cash_limit', decision: null }],
    });
    expectDocumented('recordOfflinePayment', above, 'pending');
    await expectBooks(P, 'front desk');
  });

  it('OQ-105 / BR-ACC-01: front desk may not record other modes; a consumer and an auditor may not record at all (403)', async () => {
    const account = await acct('S-3');
    for (const [token, over, label] of [
      [a.frontDesk.accessToken, { mode: 'upi' }, 'front desk upi'],
      [a.frontDesk.accessToken, { mode: 'bank_transfer' }, 'front desk transfer'],
      [a.consumer.accessToken, {}, 'consumer'],
      [a.auditor.accessToken, {}, 'auditor'],
    ] as const) {
      const res = await offline(token, body(account, over));
      expect(res.status, label).toBe(403);
      expect(res.body.error.code, label).toBe('FORBIDDEN');
      expectDocumented('recordOfflinePayment', res, label);
    }
  });

  it('PAY-04: the property manager and the tenant administrator record bank transfer, UPI and demand draft', async () => {
    const account = await acct('S-3');
    for (const [token, mode] of [
      [a.pm.accessToken, 'bank_transfer'],
      [admin, 'upi'],
      [a.accountant.accessToken, 'demand_draft'],
    ] as const) {
      const res = await offline(token, body(account, { mode, amountMinor: 1_000, bankName: 'Synthetic Test Bank' }));
      expect(res.status, `${mode} ${JSON.stringify(res.body)}`).toBe(201);
      expect(res.body.mode).toBe(mode);
    }
    await expectBooks(P, 'modes');
  });

  it('PAY-04 validation: no key, a bad key, zero, a fraction, 2^53, a cheque, a future date, a malformed account, an unknown field are 400', async () => {
    const account = await acct('S-3');
    const tomorrow = new Date(`${today()}T00:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const cases: [unknown, string | null, string][] = [
      [body(account), null, 'no key'],
      [body(account), 'bad key!', 'bad key'],
      [body(account, { amountMinor: 0 }), newKey(h), 'zero'],
      [body(account, { amountMinor: 1.5 }), newKey(h), 'fraction'],
      [body(account, { amountMinor: 2 ** 53 }), newKey(h), '2^53'],
      [body(account, { mode: 'cheque' }), newKey(h), 'cheque (slice 3)'],
      [body(account, { paymentDate: tomorrow.toISOString().slice(0, 10) }), newKey(h), 'future'],
      [body('not-a-uuid'), newKey(h), 'malformed account'],
      [body(account, { surprise: true }), newKey(h), 'unknown field'],
      [body(account, { allocations: [{ invoiceId: 'nope', amountMinor: 1 }] }), newKey(h), 'malformed allocation'],
    ];
    for (const [b0, key, label] of cases) {
      const res = await offline(a.accountant.accessToken, b0, key);
      expect(res.status, `${label} ${JSON.stringify(res.body)}`).toBe(400);
      expectDocumented('recordOfflinePayment', res, label);
    }
  });

  it('BR-PAY-06: a date more than 30 days back waits for a property manager (backdate approval)', async () => {
    const res = await offline(
      a.accountant.accessToken,
      body(await acct('S-3'), { paymentDate: daysAgo(31), mode: 'upi' }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      state: 'pending_confirmation',
      approvals: [{ kind: 'backdate', decision: null }],
    });
  });

  it('ADR-0007: a replay with the same key and body answers the first payment; the key with another body is 422', async () => {
    const key = newKey(h);
    const first = await offline(a.accountant.accessToken, body(await acct('S-3'), { amountMinor: 1_234 }), key);
    expect(first.status).toBe(201);
    const again = await offline(a.accountant.accessToken, body(await acct('S-3'), { amountMinor: 1_234 }), key);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.receipt.number).toBe(first.body.receipt.number);
    const reused = await offline(a.accountant.accessToken, body(await acct('S-3'), { amountMinor: 4_321 }), key);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expectDocumented('recordOfflinePayment', reused, 'reused');
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment WHERE amount_minor = 1234`,
    );
    expect(n!.n).toBe('1');
  });

  it('BR-ACC-01 / NFR-08: another tenant, a manager of another property and an account of another property are 404 with one denial row', async () => {
    const account = await acct('S-3');
    const before = Number((await denialRows(h, account))[0]!.n);
    const foreign = await offline(b.admin.accessToken, body(account), newKey(h));
    expect(foreign.status).toBe(404);
    expectDocumented('recordOfflinePayment', foreign, 'another tenant');
    const pm2 = await offline(a.pm2.accessToken, body(account), newKey(h));
    expect(pm2.status).toBe(404);
    // An account of p1 named in a payment of p2 (the tenant administrator holds both): not found in p2.
    await expectStatus(
      await h.req('post', `/properties/${a.p2}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Club Payments Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    );
    const crossed = await offline(admin, body(account), newKey(h), a.p2);
    expect(crossed.status, JSON.stringify(crossed.body)).toBe(404);
    expect(Number((await denialRows(h, account))[0]!.n) - before).toBe(1);
  });

  it('BR-BIL-08: an invoice with a payment allocation cannot be cancelled (422 INVOICE_HAS_ALLOCATIONS)', async () => {
    const paid = await sql<{ id: string; version: number }>(
      h,
      `SELECT id, version FROM receivables.invoice WHERE property_id = $1 AND amount_paid_minor > 0 ORDER BY sequence_no LIMIT 1`,
      [P],
    );
    const res = await h.req('post', `/properties/${P}/invoices/${paid[0]!.id}/cancel`, {
      token: admin,
      body: { reason: 'Billed in error', version: paid[0]!.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INVOICE_HAS_ALLOCATIONS');
  });

  it('ADM-01: recording and posting are audited with ids and paise only', async () => {
    const res = await offline(
      a.accountant.accessToken,
      body(await acct('S-1'), { amountMinor: 777, reference: 'SYNTH-REF-77' }),
    );
    expect(res.status).toBe(201);
    const rows = await sql<{ action: string; after: Record<string, unknown> }>(
      h,
      `SELECT action, after FROM audit.audit_log WHERE entity_id IN ($1, $2) ORDER BY occurred_at, id`,
      [res.body.id, res.body.receipt.id],
    );
    expect(rows.map((r) => r.action)).toEqual([
      'receivables.payment.recorded',
      'receivables.payment.posted',
      'receivables.receipt.issued',
    ]);
    expect(JSON.stringify(rows)).not.toContain('SYNTH-REF-77');
  });
});

describe('BR-PAY-06 / BR-PAY-07 / OQ-07 POST .../payments/{paymentId}/confirm and /reject', () => {
  async function pendingCash(amount = 2_500_000, date: string = today()) {
    const res = await offline(
      a.frontDesk.accessToken,
      body(await acct('S-3'), { amountMinor: amount, paymentDate: date }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.state).toBe('pending_confirmation');
    return res.body as { id: string; version: number };
  }

  it('BR-PAY-07: an accountant confirms front-desk cash above the limit; it posts with the next receipt number', async () => {
    const p = await pendingCash();
    const res = await confirm(a.accountant.accessToken, p.id, { version: p.version });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented('confirmPayment', res, 'happy');
    expect(res.body).toMatchObject({ state: 'success', approvals: [{ kind: 'cash_limit', decision: 'approved' }] });
    expect(res.body.receipt.number).toMatch(new RegExp(`^RCT/${yy}/\\d{6}$`));
    await expectBooks(P, 'confirmed');
  });

  it('OQ-07: both approvals: the accountant gives the cash limit (still pending), the property manager the back-dating (posted)', async () => {
    const p = await pendingCash(2_500_000, daysAgo(40));
    const one = await confirm(a.accountant.accessToken, p.id, { version: p.version });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.state).toBe('pending_confirmation');
    const two = await confirm(a.pm.accessToken, p.id, { version: one.body.version });
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    expect(two.body.state).toBe('success');
    expect(two.body.approvals.map((x: { decision: string }) => x.decision)).toEqual(['approved', 'approved']);
  });

  it('OQ-106 / BR-ACC-01: the accountant cannot approve back-dating; front desk, an auditor and a consumer cannot decide (403)', async () => {
    const res = await offline(a.pm.accessToken, body(await acct('S-3'), { paymentDate: daysAgo(45), mode: 'upi' }));
    const p = res.body as { id: string; version: number };
    for (const [token, label] of [
      [a.accountant.accessToken, 'accountant'],
      [a.pm.accessToken, 'the recorder'],
      [a.frontDesk.accessToken, 'front desk'],
      [a.auditor.accessToken, 'auditor'],
      [a.consumer.accessToken, 'consumer'],
    ] as const) {
      const c = await confirm(token, p.id, { version: p.version });
      expect(c.status, label).toBe(403);
      expectDocumented('confirmPayment', c, label);
    }
    const ok = await confirm(admin, p.id, { version: p.version });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.state).toBe('success');
  });

  it('ADR-0007: confirm needs a key, replays with it, refuses it for another body; a stale version is 409; a posted payment is 409', async () => {
    const p = await pendingCash();
    const none = await confirm(a.accountant.accessToken, p.id, { version: p.version }, null);
    expect(none.status).toBe(400);
    expectDocumented('confirmPayment', none, 'no key');
    const stale = await confirm(a.accountant.accessToken, p.id, { version: p.version + 5 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expectDocumented('confirmPayment', stale, 'stale');
    const key = newKey(h);
    const first = await confirm(a.accountant.accessToken, p.id, { version: p.version }, key);
    expect(first.status).toBe(200);
    const again = await confirm(a.accountant.accessToken, p.id, { version: p.version }, key);
    expect(again.status).toBe(200);
    expect(again.body.receipt.id).toBe(first.body.receipt.id);
    const reused = await confirm(a.accountant.accessToken, p.id, { version: p.version + 1 }, key);
    expect(reused.status).toBe(422);
    expectDocumented('confirmPayment', reused, 'reused');
    const posted = await confirm(a.accountant.accessToken, p.id, { version: first.body.version });
    expect(posted.status).toBe(409);
    expect(posted.body.error.code).toBe('INVALID_STATE');
    expectDocumented('confirmPayment', posted, 'posted');
  });

  it('OQ-07: a rejection needs a reason, is terminal, consumes no number and keeps its reason for staff', async () => {
    const p = await pendingCash();
    const [before] = await sql<{ next: number }>(
      h,
      `SELECT next_number AS next FROM receivables.number_series WHERE property_id = $1 AND series = 'receipt'`,
      [P],
    );
    for (const reason of [undefined, '', 'x'.repeat(501)]) {
      const res = await reject(a.accountant.accessToken, p.id, { version: p.version, reason });
      expect(res.status, String(reason)).toBe(400);
      expectDocumented('rejectPayment', res, 'reason');
    }
    const res = await reject(a.accountant.accessToken, p.id, { version: p.version, reason: 'Not handed over' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented('rejectPayment', res, 'happy');
    expect(res.body).toMatchObject({
      state: 'rejected',
      receipt: null,
      approvals: [{ kind: 'cash_limit', decision: 'rejected', reason: 'Not handed over' }],
    });
    const again = await reject(a.accountant.accessToken, p.id, { version: res.body.version, reason: 'Again' });
    expect(again.status).toBe(409);
    expectDocumented('rejectPayment', again, 'terminal');
    const conf = await confirm(a.accountant.accessToken, p.id, { version: res.body.version });
    expect(conf.status).toBe(409);
    const [after] = await sql<{ next: number }>(
      h,
      `SELECT next_number AS next FROM receivables.number_series WHERE property_id = $1 AND series = 'receipt'`,
      [P],
    );
    expect(after!.next).toBe(before!.next);
  });

  it('BR-ACC-01: reject by front desk, an auditor or a consumer is 403; another tenant and an unknown id are 404 with one denial row', async () => {
    const p = await pendingCash();
    for (const token of [a.frontDesk.accessToken, a.auditor.accessToken, a.consumer.accessToken]) {
      const res = await reject(token, p.id, { version: p.version, reason: 'No' });
      expect(res.status).toBe(403);
      expectDocumented('rejectPayment', res, 'forbidden');
    }
    const before = Number((await denialRows(h, p.id))[0]!.n);
    const foreign = await reject(b.admin.accessToken, p.id, { version: p.version, reason: 'No' });
    expect(foreign.status).toBe(404);
    expectDocumented('rejectPayment', foreign, 'foreign');
    const foreignConfirm = await confirm(b.admin.accessToken, p.id, { version: p.version });
    expect(foreignConfirm.status).toBe(404);
    expect(Number((await denialRows(h, p.id))[0]!.n) - before).toBe(2);
    const missing = '0196f7aa-0000-7000-8000-00000000dead';
    const unknown = await reject(a.accountant.accessToken, missing, { version: 1, reason: 'No' });
    expect(unknown.status).toBe(404);
    expect(Number((await denialRows(h, missing))[0]!.n)).toBe(1);
    expect((await reject(a.accountant.accessToken, 'not-a-uuid', { version: 1, reason: 'No' })).status).toBe(400);
  });
});

describe('BR-ACC-01 / API-08 GET payments and receipts (staff)', () => {
  it('API-08: payments list newest first in pages with filters; the auditor reads, front desk and a consumer do not (403)', async () => {
    const res = await h.get(PAY(P), a.auditor.accessToken, { limit: 2 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented('listPayments', res, 'list');
    expect(res.body.items).toHaveLength(2);
    expect(res.body.pageInfo.nextCursor).toEqual(expect.any(String));
    const next = await h.get(PAY(P), a.auditor.accessToken, { limit: 2, cursor: res.body.pageInfo.nextCursor });
    expect(next.body.items[0].id < res.body.items[1].id).toBe(true);
    const pending = await h.get(PAY(P), admin, { state: 'pending_confirmation', limit: 50 });
    expect(pending.body.items.every((x: { state: string }) => x.state === 'pending_confirmation')).toBe(true);
    const account = await acct('S-1');
    const byAccount = await h.get(PAY(P), admin, { accountId: account, limit: 50 });
    expect(byAccount.body.items.every((x: { accountId: string }) => x.accountId === account)).toBe(true);
    const fields = await h.get(PAY(P), admin, { limit: 1, fields: 'id,state' });
    expect(Object.keys(fields.body.items[0]).sort()).toEqual(['id', 'state']);
    for (const token of [a.frontDesk.accessToken, a.consumer.accessToken]) {
      const f = await h.get(PAY(P), token);
      expect(f.status).toBe(403);
      expectDocumented('listPayments', f, 'forbidden');
    }
    const foreign = await h.get(PAY(P), b.admin.accessToken);
    expect(foreign.status).toBe(404);
    expectDocumented('listPayments', foreign, 'foreign');
    expect((await h.get(PAY(P), admin, { state: 'lost' })).status).toBe(400);
  });

  it('BR-ACC-01: one payment with allocations, approvals and its receipt; another tenant and an unknown id are 404 with a denial row', async () => {
    const list = await h.get(PAY(P), admin, { state: 'success', limit: 1 });
    const id = list.body.items[0].id as string;
    const res = await h.get(`${PAY(P)}/${id}`, a.accountant.accessToken);
    expect(res.status).toBe(200);
    expectDocumented('getPayment', res, 'get');
    expect(res.body.receipt).toMatchObject({ id: expect.any(String), number: expect.stringMatching(/^RCT\//) });
    const before = Number((await denialRows(h, id))[0]!.n);
    const foreign = await h.get(`${PAY(P)}/${id}`, b.admin.accessToken);
    expect(foreign.status).toBe(404);
    expectDocumented('getPayment', foreign, 'foreign');
    const pm2 = await h.get(`${PAY(a.p2)}/${id}`, admin);
    expect(pm2.status).toBe(404);
    expect(Number((await denialRows(h, id))[0]!.n) - before).toBe(2);
    expect((await h.get(`${PAY(P)}/not-a-uuid`, admin)).status).toBe(400);
  });

  it('RCT-01 / ADR-0008: receipts list and read for staff incl. front desk; a consumer is 403; another property is 404; no number filter exists', async () => {
    const res = await h.get(`/properties/${P}/receipts`, a.frontDesk.accessToken, { limit: 50 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented('listReceipts', res, 'list');
    const ids = res.body.items.map((x: { id: string }) => x.id);
    expect(ids.length).toBeGreaterThan(3);
    expect(JSON.stringify(res.body)).not.toMatch(/token|hmac/i);
    const one = await h.get(`/properties/${P}/receipts/${ids[0]}`, a.auditor.accessToken);
    expect(one.status).toBe(200);
    expectDocumented('getReceipt', one, 'get');
    expect(one.body).toMatchObject({ id: ids[0], state: 'issued', currency: 'INR' });
    const consumer = await h.get(`/properties/${P}/receipts`, a.consumer.accessToken);
    expect(consumer.status).toBe(403);
    expectDocumented('listReceipts', consumer, 'consumer');
    const before = Number((await denialRows(h, ids[0]))[0]!.n);
    const other = await h.get(`/properties/${a.p2}/receipts/${ids[0]}`, admin);
    expect(other.status).toBe(404);
    expectDocumented('getReceipt', other, 'other property');
    expect(Number((await denialRows(h, ids[0]))[0]!.n) - before).toBe(1);
    // ADR-0008 A1: the staff number search is not in this slice; an unknown query is refused, never a lookup.
    expect((await h.get(`/properties/${P}/receipts`, admin, { number: `RCT/${yy}/000001` })).status).toBe(400);
  });
});

describe('RCT-02 / OQ-121 / ADM-04 the number-series routes show and edit receipt series', () => {
  it('RCT-02 / OQ-121: a receipt series is listed and paged through the number-series routes with series `receipt`', async () => {
    const [receiptSeries] = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.number_series WHERE property_id = $1 AND series = 'receipt'`,
      [P],
    );
    expect(receiptSeries, 'a receipt series exists after the payments above').toBeDefined();
    const list = await h.get(`/properties/${P}/number-series`, admin, { limit: 200 });
    expect(list.status).toBe(200);
    const listed = list.body.items.find((x: { id: string }) => x.id === receiptSeries!.id);
    expect(listed).toMatchObject({ series: 'receipt', prefix: 'RCT', used: true });
    // Paged one at a time, the receipt series is on one of the pages.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await h.get(`/properties/${P}/number-series`, admin, cursor ? { limit: 1, cursor } : { limit: 1 });
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((x: { id: string }) => x.id));
      cursor = page.body.pageInfo.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(seen).toContain(receiptSeries!.id);
  });

  it('ADM-04 / OQ-121: a receipt series takes a new prefix and next number before its first use; after it, 409 NUMBER_SERIES_IN_USE', async () => {
    const [entity] = await sql<{ id: string; tax_registration: string | null }>(
      h,
      `SELECT id, tax_registration FROM receivables.collecting_entity WHERE property_id = $1 AND cancelled_at IS NULL`,
      [P],
    );
    const year = fyYear(today(), 4) + 1;
    const unused = `0196f7aa-0000-7000-8000-${Date.now().toString(16).padStart(12, '0').slice(-12)}`;
    // Synthetic fixture: next year's receipt series, open and unused (the first posting otherwise opens and uses it at once).
    await sql(
      h,
      `INSERT INTO receivables.number_series
         (id, tenant_id, property_id, collecting_entity_id, series, financial_year, tax_registration, prefix, next_number)
       VALUES ($1, $2, $3, $4, 'receipt', $5, $6, 'RCN', 1)`,
      [unused, a.tenantId, P, entity!.id, year, entity!.tax_registration],
    );
    const patched = await h.patch(`/properties/${P}/number-series/${unused}`, admin, {
      version: 1,
      prefix: 'RCQ',
      nextNumber: 50,
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({ id: unused, series: 'receipt', prefix: 'RCQ', nextNumber: 50, used: false });
    // Back to 1, so the books check of later tests (next number = issued + 1) holds for this unused series too.
    const back = await h.patch(`/properties/${P}/number-series/${unused}`, admin, {
      version: patched.body.version,
      nextNumber: 1,
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    const [used] = await sql<{ id: string; version: number }>(
      h,
      `SELECT id, version FROM receivables.number_series WHERE property_id = $1 AND series = 'receipt' AND first_used_at IS NOT NULL`,
      [P],
    );
    const locked = await h.patch(`/properties/${P}/number-series/${used!.id}`, admin, {
      version: used!.version,
      nextNumber: 999,
    });
    expect(locked.status, JSON.stringify(locked.body)).toBe(409);
    expect(locked.body.error.code).toBe('NUMBER_SERIES_IN_USE');
  });
});

describe('BR-ACC-02 GET /me/payments and /me/receipts', () => {
  it('BR-ACC-02: an active occupant sees the posted payments and receipts of their unit and no other unit', async () => {
    const resident = await consumerFor('+919800000921', 'S-2', 'Slice Two Resident');
    const other = await consumerFor('+919800000922', 'S-3', 'Other Unit Resident');
    const s2 = await acct('S-2');
    const res = await h.get('/me/payments', resident, { propertyId: P, limit: 50 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented('listMyPayments', res, 'me payments');
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(
      res.body.items.every((x: { accountId: string; state: string }) => x.accountId === s2 && x.state === 'success'),
    ).toBe(true);
    expect(Object.keys(res.body.items[0])).not.toContain('recordedBy');
    const receipts = await h.get('/me/receipts', resident, { propertyId: P, limit: 50 });
    expect(receipts.status).toBe(200);
    expectDocumented('listMyReceipts', receipts, 'me receipts');
    expect(receipts.body.items.every((x: { accountId: string }) => x.accountId === s2)).toBe(true);
    const theirs = await h.get('/me/payments', other, { propertyId: P, limit: 50 });
    expect(theirs.body.items.every((x: { accountId: string }) => x.accountId !== s2)).toBe(true);
    // A consumer of another tenant naming this property is not found there (BR-ACC-01).
    const foreign = await h.get('/me/payments', await freshToken(h, b.consumer), { propertyId: P });
    expect(foreign.status).toBe(404);
    expect((await h.get('/me/receipts', resident, { propertyId: P, number: '1' })).status).toBe(400);
  });
});

describe('RCT-02 / BR-MNY-05 concurrency over HTTP', () => {
  it('RCT-02 @concurrency: 20 offline payments posted at once take 20 consecutive receipt numbers; the books balance', async () => {
    const [before] = await sql<{ next: number }>(
      h,
      `SELECT next_number AS next FROM receivables.number_series WHERE property_id = $1 AND series = 'receipt'`,
      [P],
    );
    const accounts = [await acct('S-1'), await acct('S-2'), await acct('S-3')];
    const post = async (i: number) => {
      const key = newKey(h);
      for (let attempt = 0; attempt < 30; attempt++) {
        const res = await offline(a.accountant.accessToken, body(accounts[i % 3]!, { amountMinor: 1_000 + i }), key);
        if (res.status !== 409 || res.body.error?.code !== 'CONFLICT') return res;
      }
      throw new Error('still contended');
    };
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => post(i)));
    for (const r of results) expect(r.status, JSON.stringify(r.body)).toBe(201);
    const numbers = results.map((r) => Number((r.body.receipt.number as string).slice(-6))).sort((x, y) => x - y);
    // Run alone (-t @concurrency) the property may have no receipt yet: the series then starts at 1.
    const first = before?.next ?? 1;
    expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => first + i));
    await expectBooks(P, '20 at once');
  }, 180_000);
});
