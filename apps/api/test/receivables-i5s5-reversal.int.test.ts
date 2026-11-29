import { REVERSAL_EVENT_SCHEMAS } from '@propsquare/contracts';
import type { FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainRunPosts } from './support/e2e-worker';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, makeProperty, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { buildWorld, createStaff, freshToken, type TenantWorld, type World } from './support/world';

/**
 * I5 slice 5 over HTTP (PAY-07, OQ-07, RCT-02, RCT-06, BR-PAY-08, BR-MNY-03 to 05, PAY-02, BR-BIL-05, BR-BIL-08, E2E-05,
 * BR-ACC-01, NFR-08; ADR-0007, ADR-0008, ADR-0011, ADR-0015): request, approve and reject a payment reversal (cash, a cleared
 * cheque, an online capture), the payment detail with its reversal requests, the receipts with their cancelled cause, and E2E-05
 * at API level (40 percent, the rest plus INR 500, the next invoice run applies the advance, ledger equals cache; a reversal of
 * the overpayment then reverses the run's application first). Every route: happy path, validation, permission per role (the
 * requester never decides), tenant and property isolation (404 with a denial row), idempotent replay and key reuse, stale version
 * and illegal transition. Every answer is checked against the documented statuses and codes. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let credentialId: string;
let gateway: FakePaymentGateway;
const units: Record<string, string> = {};
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S5-0001';

const PAY = (p: string) => `/properties/${p}/payments`;
const headers = (key: string | null): Record<string, string> => (key ? { 'Idempotency-Key': key } : {});
const offline = (token: string, body: unknown) =>
  h.req('post', `${PAY(P)}/offline`, { token, body, headers: headers(newKey(h)) });
const requestReversal = (
  token: string | null,
  paymentId: string,
  body: unknown,
  key: string | null = newKey(h),
  p = P,
  extra: Record<string, string> = {},
) => h.req('post', `${PAY(p)}/${paymentId}/reversal-requests`, { token, body, headers: { ...headers(key), ...extra } });
const approve = (
  token: string | null,
  paymentId: string,
  requestId: string,
  body: unknown,
  key: string | null = newKey(h),
  p = P,
  extra: Record<string, string> = {},
) =>
  h.req('post', `${PAY(p)}/${paymentId}/reversal-requests/${requestId}/approve`, {
    token,
    body,
    headers: { ...headers(key), ...extra },
  });
const reject = (
  token: string | null,
  paymentId: string,
  requestId: string,
  body: unknown,
  p = P,
  extra: Record<string, string> = {},
) => h.req('post', `${PAY(p)}/${paymentId}/reversal-requests/${requestId}/reject`, { token, body, headers: extra });
const sendHook = (d: { rawBody: Uint8Array; signature: string | null; eventId: string | null }) =>
  h
    .req('post', `/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`, {
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': d.signature!,
        'x-razorpay-event-id': d.eventId!,
      },
    })
    .send(Buffer.from(d.rawBody).toString('utf8'));
const today = () => todayIst(h);
const cash = (accountId: string, amountMinor = 118_000) => ({
  accountId,
  mode: 'cash',
  amountMinor,
  paymentDate: today(),
});
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const invoiceOf = async (id: string) => (await h.get(`/properties/${P}/invoices/${id}`, admin)).body;
const pending = (body: { reversalRequests: { id: string; state: string; version: number }[] }) =>
  body.reversalRequests.find((r) => r.state === 'pending')!;

async function freshInvoice(code: string, lines: unknown[] = [LINE]): Promise<string> {
  const res = await postInvoice(h, admin, P, unitBody(units[code]!, lines));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function paidCash(code: string, amountMinor = 118_000) {
  await freshInvoice(code);
  const res = await offline(a.accountant.accessToken, cash(await acct(code), amountMinor));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number; receipt: { id: string; number: string } };
}

/** BR-MNY-04 / BR-MNY-05: caches equal the ledger; receipt numbers distinct and gapless whatever their state. */
async function expectBooks(label: string, p = P) {
  const accounts = await sql<{ id: string; balance: string; advance: string }>(
    h,
    `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
      WHERE property_id = $1`,
    [p],
  );
  for (const x of accounts) {
    const [l] = await sql<{ b: string; a: string; neg: string }>(
      h,
      `SELECT COALESCE(sum(balance_delta), 0)::text AS b, COALESCE(sum(advance_delta), 0)::text AS a,
              count(*) FILTER (WHERE balance_after < 0 OR advance_after < 0)::text AS neg
         FROM receivables.ledger_entry WHERE account_id = $1`,
      [x.id],
    );
    expect(l!.b, `${label}: balance ${x.id}`).toBe(x.balance);
    expect(l!.a, `${label}: advance ${x.id}`).toBe(x.advance);
    expect(l!.neg, `${label}: no negative running balance`).toBe('0');
  }
  const series = await sql<{ n: string; mx: string | null; d: string; next: number }>(
    h,
    `SELECT count(r.id)::text AS n, max(r.sequence_no)::text AS mx, count(DISTINCT r.sequence_no)::text AS d, s.next_number AS next
       FROM receivables.number_series s LEFT JOIN receivables.receipt r ON r.number_series_id = s.id
      WHERE s.property_id = $1 AND s.series = 'receipt' GROUP BY s.id`,
    [p],
  );
  for (const s of series) {
    expect(s.d, `${label}: receipt numbers distinct`).toBe(s.n);
    expect(s.mx ?? '0', `${label}: receipt numbers gapless`).toBe(s.n);
    expect(String(s.next), `${label}: next receipt number`).toBe(String(Number(s.n) + 1));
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
  await node(h, P, admin, { name: 'Tower R' });
  await unitType(h, P, admin, 'Flat', 'flat');
  // R-1 to R-11 (slice 5) and R-12 to R-24 (fix pass, contract-tester E1 to E6 and F).
  const codes = Array.from({ length: 24 }, (_, i) => `R-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower R,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entity = await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Five Reversal Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entity.id as string}/gateway-credential`, {
    token: admin,
    body: { keyId: 'rzp_test_SYNTHS50001', keySecret: 'SYNTH-KEY-SECRET-S5-0001', webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('PAY-07 / RCT-06 a reversal over HTTP', () => {
  it('PAY-07: an accountant requests (201), a property manager approves (200): the payment is reversed, the invoice reopened, the receipt cancelled keeping its number with its cause; the events and audit rows follow', async () => {
    const inv = await freshInvoice('R-1');
    const paid = await offline(a.accountant.accessToken, cash(await acct('R-1'), 150_000));
    expect(paid.status).toBe(201);
    const asked = await requestReversal(a.accountant.accessToken, paid.body.id, {
      reason: 'Entered against the wrong flat',
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expectDocumented('requestPaymentReversal', asked, 'request');
    expectShape('Payment', asked.body, 'request');
    expect(asked.body).toMatchObject({
      state: 'success',
      reversalRequests: [
        { state: 'pending', reason: 'Entered against the wrong flat', requestedBy: a.accountant.userId },
      ],
    });
    const q = pending(asked.body);
    const done = await approve(a.pm.accessToken, paid.body.id, q.id, { version: q.version });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expectDocumented('approvePaymentReversal', done, 'approve');
    expectShape('Payment', done.body, 'approve');
    expect(done.body).toMatchObject({
      state: 'reversed',
      allocations: [],
      allocatedMinor: 0,
      advanceMinor: 0,
      receipt: { id: paid.body.receipt.id, number: paid.body.receipt.number, state: 'cancelled' },
      reversalRequests: [{ id: q.id, state: 'approved', decidedBy: a.pm.userId }],
    });
    expect(await invoiceOf(inv)).toMatchObject({ status: 'posted', amountPaidMinor: 0 });
    const detail = await h.get(`${PAY(P)}/${paid.body.id}`, a.auditor.accessToken);
    expect(detail.status).toBe(200);
    expect(detail.body.reversalRequests).toEqual([expect.objectContaining({ id: q.id, state: 'approved' })]);
    const receipt = await h.get(`/properties/${P}/receipts/${paid.body.receipt.id}`, admin);
    expect(receipt.body).toMatchObject({
      state: 'cancelled',
      watermark: 'cancelled',
      cancelledCause: 'payment_reversed',
      number: paid.body.receipt.number,
    });
    expectShape('Receipt', receipt.body, 'receipt');
    const list = await h.get(`/properties/${P}/receipts`, admin, { limit: 100 });
    const listed = (list.body.items as { id: string; cancelledCause: string | null }[]).find(
      (r) => r.id === paid.body.receipt.id,
    );
    expect(listed?.cancelledCause).toBe('payment_reversed');
    const events = await sql<{ type: string; payload: unknown }>(
      h,
      `SELECT type, payload FROM receivables.outbox_event WHERE aggregate_id = ANY($1::uuid[]) AND type = ANY($2::text[])`,
      [[paid.body.id, paid.body.receipt.id], Object.keys(REVERSAL_EVENT_SCHEMAS)],
    );
    expect(events.map((e) => e.type).sort()).toEqual(Object.keys(REVERSAL_EVENT_SCHEMAS).sort());
    for (const e of events)
      expect(
        REVERSAL_EVENT_SCHEMAS[e.type as keyof typeof REVERSAL_EVENT_SCHEMAS].safeParse(e.payload).success,
        e.type,
      ).toBe(true);
    expect(JSON.stringify(events)).not.toContain('wrong flat');
    // OQ-157: an offline payment names no purpose or booking (both optional).
    const reversedEvent = events.find((e) => e.type === 'receivables.payment.reversed.v1')!.payload;
    expect(reversedEvent).not.toHaveProperty('purpose');
    expect(reversedEvent).not.toHaveProperty('bookingId');
    const audit = await sql<{ action: string }>(
      h,
      `SELECT action FROM audit.audit_log WHERE entity_id = ANY($1::uuid[]) AND action LIKE 'receivables.%' ORDER BY occurred_at, id`,
      [[paid.body.id, paid.body.receipt.id]],
    );
    expect(audit.map((x) => x.action)).toEqual(
      expect.arrayContaining([
        'receivables.payment.reversal.requested',
        'receivables.payment.reversal.approved',
        'receivables.payment.reversed',
        'receivables.receipt.cancelled',
      ]),
    );
    await expectBooks('cash reversal');
  });

  it('PAY-07 / OQ-07: a cleared cheque is reversed; a deposited one is 409 INVALID_STATE', async () => {
    const inv = await freshInvoice('R-2');
    const body = {
      ...cash(await acct('R-2')),
      mode: 'cheque',
      bankName: 'Synthetic Test Bank',
      chequeNumber: '005501',
      chequeDate: today(),
    };
    const chq = await offline(a.accountant.accessToken, body);
    expect(chq.status, JSON.stringify(chq.body)).toBe(201);
    const step = (version: number, status: string) =>
      h.req('post', `${PAY(P)}/${chq.body.id}/cheque-status`, {
        token: a.accountant.accessToken,
        body: { version, status, date: today() },
        headers: headers(newKey(h)),
      });
    const dep = await step(chq.body.version, 'deposited');
    const early = await requestReversal(a.accountant.accessToken, chq.body.id, { reason: 'Wrong cheque' });
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('INVALID_STATE');
    expectDocumented('requestPaymentReversal', early, 'deposited');
    const clr = await step(dep.body.version, 'cleared');
    expect(clr.status).toBe(200);
    const q = pending((await requestReversal(a.accountant.accessToken, chq.body.id, { reason: 'Wrong cheque' })).body);
    const done = await approve(a.pm.accessToken, chq.body.id, q.id, { version: q.version });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ state: 'reversed', receipt: { state: 'cancelled' } });
    expect(await invoiceOf(inv)).toMatchObject({ status: 'posted', amountPaidMinor: 0 });
    await expectBooks('cheque reversal');
  });

  it('PAY-07 / PAY-13 / OQ-157: an online capture is reversed in our books only: reversed, invoice reopened, receipt cancelled, the gateway is not called; the event names the purpose', async () => {
    const inv = await freshInvoice('R-3');
    const ordered = await h.req('post', `${PAY(P)}/online/orders`, {
      token: a.accountant.accessToken,
      body: { invoiceIds: [inv] },
      headers: headers(newKey(h)),
    });
    expect(ordered.status, JSON.stringify(ordered.body)).toBe(201);
    const paid = await gateway.checkout(ordered.body.checkout.orderId);
    const delivery = gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
    let hook = h.req('post', `/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`, {
      headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': delivery.signature!,
        'x-razorpay-event-id': delivery.eventId!,
      },
    });
    hook = hook.send(Buffer.from(delivery.rawBody).toString('utf8'));
    expect((await hook).status).toBe(200);
    expect(await invoiceOf(inv)).toMatchObject({ status: 'paid' });
    const paymentId = ordered.body.paymentId as string;
    const callsBefore = gateway.calls.length;
    const q = pending((await requestReversal(admin, paymentId, { reason: 'Paid by mistake' })).body);
    const done = await approve(a.pm.accessToken, paymentId, q.id, { version: q.version });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    // PAY-13 (R1): no refund, no order and no lookup is asked of the gateway by a reversal.
    expect(gateway.calls.slice(callsBefore)).toEqual([]);
    // OQ-157: the event carries the payment's purpose (an order for invoices), strict.
    const [event] = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = 'receivables.payment.reversed.v1'`,
      [paymentId],
    );
    expect(event!.payload).toMatchObject({ purpose: 'invoices', channel: 'online', mode: 'online' });
    expect(event!.payload).not.toHaveProperty('bookingId');
    expect(REVERSAL_EVENT_SCHEMAS['receivables.payment.reversed.v1'].safeParse(event!.payload).success).toBe(true);
    expect(done.body).toMatchObject({ channel: 'online', state: 'reversed', receipt: { state: 'cancelled' } });
    expect(await invoiceOf(inv)).toMatchObject({ status: 'posted', amountPaidMinor: 0 });
    const audit = await sql<{ after: Record<string, unknown> }>(
      h,
      `SELECT after FROM audit.audit_log WHERE entity_id = $1 AND action = 'receivables.payment.reversed'`,
      [paymentId],
    );
    expect(audit[0]!.after).toMatchObject({ gatewayRefund: false });
    await expectBooks('online reversal');
  });
});

describe('PAY-07 validation, permission, isolation, idempotency, version and state', () => {
  it('PAY-07: a missing or overlong reason, a missing version or Idempotency-Key, a rejection without a reason, a request id that is not a UUID: 400', async () => {
    const paid = await paidCash('R-4');
    for (const body of [{}, { reason: '' }, { reason: 'x'.repeat(501) }]) {
      const res = await requestReversal(a.accountant.accessToken, paid.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expectDocumented('requestPaymentReversal', res, 'request validation');
    }
    const noKey = await requestReversal(a.accountant.accessToken, paid.id, { reason: 'x' }, null);
    expect([noKey.status, noKey.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    const q = pending((await requestReversal(a.accountant.accessToken, paid.id, { reason: 'Duplicate' })).body);
    const noVersion = await approve(a.pm.accessToken, paid.id, q.id, {});
    expect(noVersion.status).toBe(400);
    expectDocumented('approvePaymentReversal', noVersion, 'approve validation');
    const noReason = await reject(a.pm.accessToken, paid.id, q.id, { version: q.version });
    expect(noReason.status).toBe(400);
    expectDocumented('rejectPaymentReversal', noReason, 'reject validation');
    const badId = await approve(a.pm.accessToken, paid.id, 'RCT-2627-000001', { version: 1 });
    expect(badId.status).toBe(400);
  });

  it('PAY-07 / BRD matrix: request by accountant or tenant administrator only; decide by property manager or tenant administrator only, never the requester (403)', async () => {
    const paid = await paidCash('R-5');
    for (const who of [a.pm, a.frontDesk, a.auditor, a.consumer]) {
      const res = await requestReversal(who.accessToken, paid.id, { reason: 'x' });
      expect(res.status, who.role).toBe(403);
      expectDocumented('requestPaymentReversal', res, `request ${who.role}`);
    }
    const asked = await requestReversal(admin, paid.id, { reason: 'Duplicate entry' });
    expect(asked.status).toBe(201);
    const q = pending(asked.body);
    for (const who of [a.accountant, a.frontDesk, a.auditor, a.consumer]) {
      const res = await approve(who.accessToken, paid.id, q.id, { version: q.version });
      expect(res.status, who.role).toBe(403);
      expectDocumented('approvePaymentReversal', res, `approve ${who.role}`);
    }
    const own = await approve(admin, paid.id, q.id, { version: q.version });
    expect([own.status, own.body.error.code]).toEqual([403, 'FORBIDDEN']);
    const ownReject = await reject(admin, paid.id, q.id, { version: q.version, reason: 'No' });
    expect(ownReject.status).toBe(403);
    expectDocumented('rejectPaymentReversal', ownReject, 'requester rejects');
    expect((await approve(a.pm.accessToken, paid.id, q.id, { version: q.version })).status).toBe(200);
  });

  it('@isolation BR-ACC-01 / NFR-08: another tenant and staff of another property get 404 with a denial row; nothing changes', async () => {
    const paid = await paidCash('R-6');
    const q = pending((await requestReversal(a.accountant.accessToken, paid.id, { reason: 'x' })).body);
    const before = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE property_id = $1`,
      [P],
    );
    for (const [token, label] of [
      [b.admin.accessToken, 'other tenant'],
      [a.pm2.accessToken, 'other property'],
    ] as const) {
      const ap = await approve(token, paid.id, q.id, { version: q.version });
      expect(ap.status, label).toBe(404);
      expectDocumented('approvePaymentReversal', ap, label);
      const rq = await requestReversal(token, paid.id, { reason: 'x' });
      expect(rq.status, label).toBe(404);
      const rj = await reject(token, paid.id, q.id, { version: q.version, reason: 'x' });
      expect(rj.status, label).toBe(404);
    }
    // A4 (fix pass): one denial row per attempt (two callers, three routes each).
    expect(Number((await denialRows(h, paid.id))[0]!.n)).toBe(6);
    const unknown = await approve(a.pm.accessToken, paid.id, h.ids.next(), { version: 1 });
    expect(unknown.status).toBe(404);
    const after = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE property_id = $1`,
      [P],
    );
    expect(after).toEqual(before);
  });

  it('ADR-0007: a request and an approval replay their first answer under the same key; another body under the key is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const paid = await paidCash('R-7');
    const k = newKey(h);
    const first = await requestReversal(a.accountant.accessToken, paid.id, { reason: 'Duplicate' }, k);
    const replay = await requestReversal(a.accountant.accessToken, paid.id, { reason: 'Duplicate' }, k);
    expect([first.status, replay.status]).toEqual([201, 201]);
    expect(replay.body.reversalRequests).toEqual(first.body.reversalRequests);
    const reused = await requestReversal(a.accountant.accessToken, paid.id, { reason: 'Other' }, k);
    expect([reused.status, reused.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    expectDocumented('requestPaymentReversal', reused, 'reuse');
    const q = pending(first.body);
    const ak = newKey(h);
    const one = await approve(a.pm.accessToken, paid.id, q.id, { version: q.version }, ak);
    const two = await approve(a.pm.accessToken, paid.id, q.id, { version: q.version }, ak);
    expect([one.status, two.status, two.body.state]).toEqual([200, 200, 'reversed']);
    const rows = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE ref_id = $1 AND entry_type = 'payment_reversed'`,
      [paid.id],
    );
    expect(rows[0]!.n).toBe('1');
  });

  it('OQ-07 / CLAUDE.md section 8: a second pending request, a stale version, a decided request and a reversed payment answer 409; a rejection frees the payment', async () => {
    const paid = await paidCash('R-8');
    const first = await requestReversal(a.accountant.accessToken, paid.id, { reason: 'Duplicate' });
    const second = await requestReversal(a.accountant.accessToken, paid.id, { reason: 'Duplicate' });
    expect([second.status, second.body.error.code]).toEqual([409, 'INVALID_STATE']);
    expectDocumented('requestPaymentReversal', second, 'second request');
    const q = pending(first.body);
    const stale = await reject(a.pm.accessToken, paid.id, q.id, { version: q.version + 1, reason: 'No' });
    expect([stale.status, stale.body.error.code]).toEqual([409, 'VERSION_CONFLICT']);
    expectDocumented('rejectPaymentReversal', stale, 'stale');
    const rejected = await reject(a.pm.accessToken, paid.id, q.id, { version: q.version, reason: 'Not a duplicate' });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expectDocumented('rejectPaymentReversal', rejected, 'reject');
    expect(rejected.body).toMatchObject({
      state: 'success',
      reversalRequests: [{ state: 'rejected', decisionReason: 'Not a duplicate' }],
    });
    const decided = await approve(a.pm.accessToken, paid.id, q.id, { version: q.version + 1 });
    expect([decided.status, decided.body.error.code]).toEqual([409, 'INVALID_STATE']);
    const again = pending(
      (await requestReversal(a.accountant.accessToken, paid.id, { reason: 'Really a duplicate' })).body,
    );
    const staleApprove = await approve(a.pm.accessToken, paid.id, again.id, { version: again.version + 5 });
    expect([staleApprove.status, staleApprove.body.error.code]).toEqual([409, 'VERSION_CONFLICT']);
    expect((await approve(a.pm.accessToken, paid.id, again.id, { version: again.version })).status).toBe(200);
    const late = await requestReversal(a.accountant.accessToken, paid.id, { reason: 'x' });
    expect([late.status, late.body.error.code]).toEqual([409, 'INVALID_STATE']);
    await expectBooks('states');
  });

  it('@concurrency PAY-07: two approvals of one request at once: one 200, one 409; one payment_reversed row', async () => {
    const paid = await paidCash('R-9');
    const q = pending((await requestReversal(a.accountant.accessToken, paid.id, { reason: 'Duplicate' })).body);
    const answers = await Promise.all([
      approve(a.pm.accessToken, paid.id, q.id, { version: q.version }),
      approve(admin, paid.id, q.id, { version: q.version }),
    ]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    for (const r of answers) expectDocumented('approvePaymentReversal', r, 'race');
    const rows = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE ref_id = $1 AND entry_type = 'payment_reversed'`,
      [paid.id],
    );
    expect(rows[0]!.n).toBe('1');
    await expectBooks('race');
  });
});

describe('E2E-05 partial payment and advance (API level, the I4 run engine)', () => {
  it('E2E-05: a resident pays 40% of an invoice, then the rest plus INR 500; the invoice is paid, 50,000 paise sits as advance, the next invoice run applies it; ledger equals cache; reversing the overpayment reverses the run’s application first', async () => {
    const unit = units['R-10']!;
    const first = await freshInvoice('R-10'); // 118,000 paise
    const account = await acct('R-10');
    const pay = (amountMinor: number) =>
      offline(a.accountant.accessToken, {
        accountId: account,
        mode: 'upi',
        amountMinor,
        paymentDate: today(),
        reference: `UPI-${h.ids.next().slice(-10)}`,
      });
    const balances = async () => {
      const x = (await accountOf(h, P, unit))!;
      return { balance: x.balance, advance: x.advance };
    };
    const forty = await pay(47_200);
    expect(forty.status, JSON.stringify(forty.body)).toBe(201);
    expect(await invoiceOf(first)).toMatchObject({ status: 'partially_paid', amountPaidMinor: 47_200 });
    expect(await balances()).toEqual({ balance: '70800', advance: '0' });
    const rest = await pay(70_800 + 50_000);
    expect(rest.status, JSON.stringify(rest.body)).toBe(201);
    expect(rest.body).toMatchObject({ allocatedMinor: 70_800, advanceMinor: 50_000 });
    expect(await invoiceOf(first)).toMatchObject({ status: 'paid', amountPaidMinor: 118_000 });
    expect(await balances()).toEqual({ balance: '0', advance: '50000' });
    await expectBooks('E2E-05 after the overpayment');

    // BR-BIL-05: the next invoice run (the I4 engine) applies the advance at posting, oldest credit first.
    const headRes = await h.post(`/properties/${P}/charge-heads`, admin, {
      name: `E2E-05 head ${h.ids.next().slice(-6)}`,
      taxRateBp: 1800,
      hsnSac: '997212',
      ledgerCode: 'GL-4100',
      allocationPriority: 950,
    });
    expect(headRes.status, JSON.stringify(headRes.body)).toBe(201);
    const plan = await h.post(`/properties/${P}/fee-plans`, admin, {
      name: `E2E-05 plan ${h.ids.next().slice(-6)}`,
      cycle: 'monthly',
      lines: [{ kind: 'fixed', chargeHeadId: headRes.body.id, amountMinor: 100_000 }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    const assigned = await h.post(`/properties/${P}/fee-plan-assignments`, admin, {
      feePlanId: plan.body.id,
      targetType: 'unit',
      targetId: unit,
    });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(201);
    const run = await h.req('post', `/properties/${P}/invoice-runs`, {
      token: admin,
      body: { kind: 'recurring', period: today() },
      headers: headers(newKey(h)),
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const posted = await h.req('post', `/properties/${P}/invoice-runs/${run.body.id as string}/post`, {
      token: admin,
      body: { version: run.body.version },
      headers: headers(newKey(h)),
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
    await drainRunPosts(h, P);
    const recurring = await sql<{ id: string; status: string; paid: string }>(
      h,
      `SELECT i.id, i.status, i.amount_paid_minor::text AS paid FROM receivables.invoice i
        WHERE i.account_id = $1 AND i.source = 'recurring'`,
      [account],
    );
    expect(recurring.map((r) => [r.status, r.paid])).toEqual([['partially_paid', '50000']]);
    expect(await balances()).toEqual({ balance: '68000', advance: '0' });
    await expectBooks('E2E-05 after the run');

    // PAY-07 / OQ-126: reversing the overpayment reverses the run's credit application first, then the payment.
    const q = pending(
      (await requestReversal(a.accountant.accessToken, rest.body.id, { reason: 'Transfer recalled' })).body,
    );
    const done = await approve(a.pm.accessToken, rest.body.id, q.id, { version: q.version });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await invoiceOf(recurring[0]!.id)).toMatchObject({ status: 'posted', amountPaidMinor: 0 });
    expect(await invoiceOf(first)).toMatchObject({ status: 'partially_paid', amountPaidMinor: 47_200 });
    const credit = await sql<{ amount: string; reverses: boolean }>(
      h,
      `SELECT amount_minor::text AS amount, reverses_id IS NOT NULL AS reverses FROM receivables.credit_application
        WHERE account_id = $1 ORDER BY created_at, id`,
      [account],
    );
    expect(credit.map((c) => [c.amount, c.reverses])).toEqual([
      ['50000', false],
      ['-50000', true],
    ]);
    // Dues: 70,800 + the run invoice 118,000; no advance.
    expect(await balances()).toEqual({ balance: '188800', advance: '0' });
    await expectBooks('E2E-05 after the reversal');
  });
});

describe('@concurrency BR-BIL-05 / OQ-126 an approval racing the invoice run that applies the same lot', () => {
  it('@concurrency BR-BIL-05 / OQ-126 / ADR-0015: the run posting and the approval serialise on the account lock; the approval commits, the run invoice ends unpaid, the books balance', async () => {
    const unit = units['R-11']!;
    await freshInvoice('R-11');
    const account = await acct('R-11');
    const paid = await offline(a.accountant.accessToken, cash(account, 168_000)); // 50,000 advance
    expect(paid.body).toMatchObject({ advanceMinor: 50_000 });
    const headRes = await h.post(`/properties/${P}/charge-heads`, admin, {
      name: `Race head ${h.ids.next().slice(-6)}`,
      taxRateBp: 0,
      ledgerCode: 'GL-4101',
      allocationPriority: 951,
    });
    expect(headRes.status, JSON.stringify(headRes.body)).toBe(201);
    const plan = await h.post(`/properties/${P}/fee-plans`, admin, {
      name: `Race plan ${h.ids.next().slice(-6)}`,
      cycle: 'monthly',
      lines: [{ kind: 'fixed', chargeHeadId: headRes.body.id, amountMinor: 30_000 }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    const assigned = await h.post(`/properties/${P}/fee-plan-assignments`, admin, {
      feePlanId: plan.body.id,
      targetType: 'unit',
      targetId: unit,
    });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(201);
    const q = pending((await requestReversal(a.accountant.accessToken, paid.body.id, { reason: 'Duplicate' })).body);
    const run = await h.req('post', `/properties/${P}/invoice-runs`, {
      token: admin,
      body: { kind: 'recurring', period: today() },
      headers: headers(newKey(h)),
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const posted = await h.req('post', `/properties/${P}/invoice-runs/${run.body.id as string}/post`, {
      token: admin,
      body: { version: run.body.version },
      headers: headers(newKey(h)),
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
    const [approved] = await Promise.allSettled([
      approve(a.pm.accessToken, paid.body.id, q.id, { version: q.version }),
      drainRunPosts(h, P),
    ]);
    expect(approved.status).toBe('fulfilled');
    if (approved.status === 'fulfilled') expect(approved.value.status, JSON.stringify(approved.value.body)).toBe(200);
    const recurring = await sql<{ status: string; paid: string }>(
      h,
      `SELECT status, amount_paid_minor::text AS paid FROM receivables.invoice WHERE account_id = $1 AND source = 'recurring'`,
      [account],
    );
    for (const r of recurring) expect([r.status, r.paid]).toEqual(['posted', '0']);
    expect((await accountOf(h, P, unit))!.advance).toBe('0');
    await expectBooks('approve vs run');
  });
});

/**
 * I5 slice 5 fix pass (contract-tester E1 to E6 and F): the coverage the slice 5 probes proved, as named tests. Synthetic data.
 */
async function onlineCapture(code: string) {
  const inv = await freshInvoice(code);
  const ordered = await h.req('post', `${PAY(P)}/online/orders`, {
    token: a.accountant.accessToken,
    body: { invoiceIds: [inv] },
    headers: headers(newKey(h)),
  });
  expect(ordered.status, JSON.stringify(ordered.body)).toBe(201);
  const paid = await gateway.checkout(ordered.body.checkout.orderId);
  const delivery = gateway.webhook('payment.captured', paid.payment, WEBHOOK_SECRET);
  expect((await sendHook(delivery)).status).toBe(200);
  return {
    inv,
    paymentId: ordered.body.paymentId as string,
    orderId: ordered.body.checkout.orderId as string,
    paid,
    delivery,
  };
}
const ROUTES = ['requestPaymentReversal', 'approvePaymentReversal', 'rejectPaymentReversal'] as const;
const countOf = async (table: string, p = P) =>
  (await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM receivables.${table} WHERE property_id = $1`, [p]))[0]!
    .n;

describe('PAY-07 contract-tester coverage: isolation, roles, headers and authentication', () => {
  it('@isolation BR-ACC-01 / NFR-08: a path through another property of the same tenant is 404 with one denial row per attempt; a request id of another payment is 404 with one denial row each', async () => {
    const paid = await paidCash('R-12');
    const other = await paidCash('R-13');
    const q = pending((await requestReversal(a.accountant.accessToken, paid.id, { reason: 'x' })).body);
    const qo = pending((await requestReversal(a.accountant.accessToken, other.id, { reason: 'x' })).body);
    const viaP2 = [
      await requestReversal(admin, paid.id, { reason: 'x' }, newKey(h), a.p2),
      await approve(admin, paid.id, q.id, { version: q.version }, newKey(h), a.p2),
      await reject(admin, paid.id, q.id, { version: q.version, reason: 'x' }, a.p2),
    ];
    viaP2.forEach((r, i) => expectDocumented(ROUTES[i]!, r, `other property ${i}`));
    expect(viaP2.map((r) => [r.status, r.body.error.code])).toEqual([
      [404, 'NOT_FOUND'],
      [404, 'NOT_FOUND'],
      [404, 'NOT_FOUND'],
    ]);
    expect(Number((await denialRows(h, paid.id))[0]!.n)).toBe(3);
    const mismatched = [
      await approve(a.pm.accessToken, paid.id, qo.id, { version: qo.version }),
      await reject(a.pm.accessToken, paid.id, qo.id, { version: qo.version, reason: 'x' }),
    ];
    mismatched.forEach((r, i) => expectDocumented(ROUTES[i + 1]!, r, `other payment's request ${i}`));
    expect(mismatched.map((r) => r.status)).toEqual([404, 404]);
    expect(Number((await denialRows(h, qo.id))[0]!.n)).toBe(2);
    for (const id of [paid.id, other.id]) {
      const still = await h.get(`${PAY(P)}/${id}`, admin);
      expect(still.body).toMatchObject({ state: 'success', reversalRequests: [{ state: 'pending' }] });
    }
  });

  it('PAY-07 / BRD matrix: an accountant, front desk, auditor or consumer may not reject (403); a tenant administrator who did not request may (200)', async () => {
    const paid = await paidCash('R-14');
    const q = pending((await requestReversal(a.accountant.accessToken, paid.id, { reason: 'x' })).body);
    for (const who of [a.accountant, a.frontDesk, a.auditor, a.consumer]) {
      const r = await reject(who.accessToken, paid.id, q.id, { version: q.version, reason: 'x' });
      expectDocumented('rejectPaymentReversal', r, `reject ${who.role}`);
      expect([r.status, r.body.error.code], who.role).toEqual([403, 'FORBIDDEN']);
    }
    const byAdmin = await reject(admin, paid.id, q.id, { version: q.version, reason: 'Not needed' });
    expectDocumented('rejectPaymentReversal', byAdmin, 'admin rejects');
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
    expect(byAdmin.body.reversalRequests).toEqual([
      expect.objectContaining({ id: q.id, state: 'rejected', decidedBy: a.admin.userId }),
    ]);
  });

  it('ADR-0007 / API-05: approve without a key or with a malformed key is 400; every route is 401 without a token and 426 below the client minimum; an approval key reused with another version is 422', async () => {
    const paid = await paidCash('R-15');
    const q = pending((await requestReversal(a.accountant.accessToken, paid.id, { reason: 'x' })).body);
    const noKey = await approve(a.pm.accessToken, paid.id, q.id, { version: q.version }, null);
    const badKey = await approve(a.pm.accessToken, paid.id, q.id, { version: q.version }, 'short');
    for (const [r, label] of [
      [noKey, 'no key'],
      [badKey, 'bad key'],
    ] as const)
      expectDocumented('approvePaymentReversal', r, label);
    expect([noKey.status, noKey.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    expect([badKey.status, badKey.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_INVALID']);
    const noAuth = [
      await requestReversal(null, paid.id, { reason: 'x' }),
      await approve(null, paid.id, q.id, { version: q.version }),
      await reject(null, paid.id, q.id, { version: q.version, reason: 'x' }),
    ];
    noAuth.forEach((r, i) => expectDocumented(ROUTES[i]!, r, `401 ${i}`));
    expect(noAuth.map((r) => [r.status, r.body.error.code])).toEqual([
      [401, 'UNAUTHENTICATED'],
      [401, 'UNAUTHENTICATED'],
      [401, 'UNAUTHENTICATED'],
    ]);
    const old = { 'x-client-version': '0.0.1' };
    const tooOld = [
      await requestReversal(a.accountant.accessToken, paid.id, { reason: 'x' }, newKey(h), P, old),
      await approve(a.pm.accessToken, paid.id, q.id, { version: q.version }, newKey(h), P, old),
      await reject(a.pm.accessToken, paid.id, q.id, { version: q.version, reason: 'x' }, P, old),
    ];
    tooOld.forEach((r, i) => expectDocumented(ROUTES[i]!, r, `426 ${i}`));
    expect(tooOld.map((r) => [r.status, r.body.error.code])).toEqual([
      [426, 'CLIENT_UPDATE_REQUIRED'],
      [426, 'CLIENT_UPDATE_REQUIRED'],
      [426, 'CLIENT_UPDATE_REQUIRED'],
    ]);
    expect(await h.get(`${PAY(P)}/${paid.id}`, admin)).toMatchObject({ body: { state: 'success' } });
    const k = newKey(h);
    expect((await approve(a.pm.accessToken, paid.id, q.id, { version: q.version }, k)).status).toBe(200);
    const reuse = await approve(a.pm.accessToken, paid.id, q.id, { version: q.version + 3 }, k);
    expectDocumented('approvePaymentReversal', reuse, 'key reuse');
    expect([reuse.status, reuse.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    await expectBooks('headers');
  });
});

describe('PAY-07 / ADR-0011 contract-tester coverage: sources, decisions and races over HTTP', () => {
  it('ADR-0011: pending_confirmation, rejected, a received cheque, a bounced cheque and an initiated online payment cannot be requested (409 INVALID_STATE), nothing written', async () => {
    const out: Record<string, unknown> = {};
    await freshInvoice('R-16');
    const acc = await acct('R-16');
    const back = new Date(Date.parse(`${today()}T00:00:00Z`) - 40 * 86_400_000).toISOString().slice(0, 10);
    const pend = await offline(a.accountant.accessToken, { ...cash(acc), paymentDate: back });
    expect(pend.body.state).toBe('pending_confirmation');
    const r1 = await requestReversal(a.accountant.accessToken, pend.body.id, { reason: 'x' });
    out.pending = [r1.status, r1.body.error?.code];
    const rej = await h.post(`${PAY(P)}/${pend.body.id}/reject`, a.pm.accessToken, {
      version: pend.body.version,
      reason: 'No',
    });
    expect(rej.body.state).toBe('rejected');
    const r2 = await requestReversal(a.accountant.accessToken, pend.body.id, { reason: 'x' });
    out.rejected = [r2.status, r2.body.error?.code];
    await freshInvoice('R-17');
    const chq = await offline(a.accountant.accessToken, {
      ...cash(await acct('R-17')),
      mode: 'cheque',
      bankName: 'Synthetic Test Bank',
      chequeNumber: '009901',
      chequeDate: today(),
    });
    expect(chq.body.state).toBe('received');
    const r3 = await requestReversal(a.accountant.accessToken, chq.body.id, { reason: 'x' });
    out.received = [r3.status, r3.body.error?.code];
    const step = (version: number, status: string) =>
      h.req('post', `${PAY(P)}/${chq.body.id}/cheque-status`, {
        token: a.accountant.accessToken,
        body: { version, status, date: today(), ...(status === 'bounced' ? { reason: 'Funds insufficient' } : {}) },
        headers: headers(newKey(h)),
      });
    const dep = await step(chq.body.version, 'deposited');
    const bnc = await step(dep.body.version, 'bounced');
    expect(bnc.body.state).toBe('bounced');
    const r4 = await requestReversal(a.accountant.accessToken, chq.body.id, { reason: 'x' });
    out.bounced = [r4.status, r4.body.error?.code];
    const inv = await freshInvoice('R-18');
    const ordered = await h.req('post', `${PAY(P)}/online/orders`, {
      token: a.accountant.accessToken,
      body: { invoiceIds: [inv] },
      headers: headers(newKey(h)),
    });
    const r5 = await requestReversal(a.accountant.accessToken, ordered.body.paymentId, { reason: 'x' });
    out.initiated = [r5.status, r5.body.error?.code];
    for (const r of [r1, r2, r3, r4, r5]) expectDocumented('requestPaymentReversal', r, 'illegal source');
    expect(out).toEqual({
      pending: [409, 'INVALID_STATE'],
      rejected: [409, 'INVALID_STATE'],
      received: [409, 'INVALID_STATE'],
      bounced: [409, 'INVALID_STATE'],
      initiated: [409, 'INVALID_STATE'],
    });
    const requests = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment_approval WHERE kind = 'reversal' AND payment_id = ANY($1::uuid[])`,
      [[pend.body.id, chq.body.id, ordered.body.paymentId]],
    );
    expect(requests[0]!.n).toBe('0');
    await expectBooks('illegal sources');
  });

  it('OQ-07 / RCT-02: a rejected request cannot be rejected again (409 reversal_decided); a new request is then approved; an approved one cannot be rejected; no receipt number is taken', async () => {
    const paid = await paidCash('R-19');
    const seriesBefore = await countOf('receipt');
    const q = pending((await requestReversal(a.accountant.accessToken, paid.id, { reason: 'x' })).body);
    expect((await reject(a.pm.accessToken, paid.id, q.id, { version: q.version, reason: 'No' })).status).toBe(200);
    const again = await reject(a.pm.accessToken, paid.id, q.id, { version: q.version + 1, reason: 'again' });
    expectDocumented('rejectPaymentReversal', again, 're-reject');
    expect([again.status, again.body.error.code, again.body.error.details]).toEqual([
      409,
      'INVALID_STATE',
      [{ reason: 'reversal_decided' }],
    ]);
    const q2 = pending((await requestReversal(a.accountant.accessToken, paid.id, { reason: 'Really' })).body);
    expect(q2.id).not.toBe(q.id);
    const done = await approve(a.pm.accessToken, paid.id, q2.id, { version: q2.version });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.reversalRequests.map((r: { state: string }) => r.state)).toEqual(['rejected', 'approved']);
    const late = await reject(a.pm.accessToken, paid.id, q2.id, { version: q2.version + 1, reason: 'late' });
    expectDocumented('rejectPaymentReversal', late, 'reject approved');
    expect([late.status, late.body.error.code]).toEqual([409, 'INVALID_STATE']);
    expect(await countOf('receipt')).toBe(seriesBefore);
    const rcpt = await h.get(`/properties/${P}/receipts/${paid.receipt.id}`, admin);
    expect(rcpt.body).toMatchObject({
      number: paid.receipt.number,
      state: 'cancelled',
      cancelledCause: 'payment_reversed',
    });
    await expectBooks('re-decide');
  });

  it('OQ-142 / BR-PAY-02 / ADR-0006: a second capture posted to advance is reversed; after the order payment is reversed, webhook redelivery, a fresh event, order.paid and /verify change nothing', async () => {
    const first = await onlineCapture('R-20');
    const second = await gateway.checkout(first.orderId);
    expect((await sendHook(gateway.webhook('payment.captured', second.payment, WEBHOOK_SECRET))).status).toBe(200);
    const [extra] = await sql<{ id: string; review: string | null }>(
      h,
      `SELECT id, capture_review AS review FROM receivables.payment WHERE gateway_payment_id = $1`,
      [second.payment.paymentId],
    );
    expect(extra?.review).toBe('second_capture');
    const asked = await requestReversal(a.accountant.accessToken, extra!.id, { reason: 'Second capture returned' });
    expectDocumented('requestPaymentReversal', asked, 'second capture');
    const q = pending(asked.body);
    const done = await approve(a.pm.accessToken, extra!.id, q.id, { version: q.version });
    expectDocumented('approvePaymentReversal', done, 'second capture');
    expect([done.status, done.body.state, done.body.advanceMinor]).toEqual([200, 'reversed', 0]);
    expect(await invoiceOf(first.inv)).toMatchObject({ status: 'paid' });
    const [ev] = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = 'receivables.payment.reversed.v1'`,
      [extra!.id],
    );
    expect(REVERSAL_EVENT_SCHEMAS['receivables.payment.reversed.v1'].safeParse(ev?.payload).success).toBe(true);
    expect(ev?.payload).toMatchObject({ invoices: [], reversedMinor: '0', advanceReversedMinor: '118000' });
    await expectBooks('second capture');

    const q2 = pending(
      (await requestReversal(a.accountant.accessToken, first.paymentId, { reason: 'Wrong flat' })).body,
    );
    expect((await approve(a.pm.accessToken, first.paymentId, q2.id, { version: q2.version })).status).toBe(200);
    const [ledgerBefore, paymentsBefore] = [await countOf('ledger_entry'), await countOf('payment')];
    const same = await sendHook(first.delivery);
    const fresh = await sendHook(gateway.webhook('payment.captured', first.paid.payment, WEBHOOK_SECRET));
    const orderPaid = await sendHook(gateway.webhook('order.paid', first.paid.payment, WEBHOOK_SECRET));
    const verify = await h.req('post', `${PAY(P)}/${first.paymentId}/verify`, {
      token: a.accountant.accessToken,
      body: { gatewayPaymentId: first.paid.payment.paymentId, signature: first.paid.signature },
      headers: headers(newKey(h)),
    });
    expectDocumented('verifyOnlinePayment', verify, 'verify after reversal');
    expect([same.status, fresh.status, orderPaid.status, verify.status]).toEqual([200, 200, 200, 200]);
    expect(verify.body.state).toBe('reversed');
    expect([await countOf('ledger_entry'), await countOf('payment')]).toEqual([ledgerBefore, paymentsBefore]);
    const now = await h.get(`${PAY(P)}/${first.paymentId}`, admin);
    expect(now.body).toMatchObject({ state: 'reversed', receipt: { state: 'cancelled' } });
    expect(await invoiceOf(first.inv)).toMatchObject({ status: 'posted', amountPaidMinor: 0 });
    await expectBooks('after redelivery');
  });

  it('@concurrency PAY-07: two requests of one payment at once under different keys: one 201, one 409; one request stored', async () => {
    const paid = await paidCash('R-21');
    const answers = await Promise.all([
      requestReversal(a.accountant.accessToken, paid.id, { reason: 'a' }),
      requestReversal(admin, paid.id, { reason: 'b' }),
    ]);
    answers.forEach((r) => expectDocumented('requestPaymentReversal', r, 'race'));
    expect(answers.map((r) => r.status).sort()).toEqual([201, 409]);
    const stored = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment_approval WHERE kind = 'reversal' AND payment_id = $1`,
      [paid.id],
    );
    expect(stored[0]!.n).toBe('1');
  });
});

/**
 * I5 slice 5 fix pass (OQ-155, OQ-67, OQ-04; ADR-0015): a reversal approval is a money write under the full posting gate. A
 * property of its own (an entity change on the shared property would stop the other tests), its own property manager. Last in the
 * file: it moves the harness clock one day forward so the successor entity takes effect.
 */
describe('OQ-155 a reversal approval under the posting gate, over HTTP', () => {
  it('OQ-155: a waiting request blocks an entity change (409 ENTITY_CHANGE_BLOCKED reversal_pending); with a change pending the approval is 409 ENTITY_CHANGE_PENDING; once the successor is in force 409 INVALID_STATE entity_changed; rejections still answer 200; nothing moves; BR-MNY-04', async () => {
    const N = await makeProperty(h, admin, 'Reversal Gate', { unitCodes: ['G-1', 'G-2'] });
    const pm = await createStaff(h, admin, 'PROPERTY_MANAGER', [N.id], 'pm-reversal-gate');
    const NP = (id = '') => `/properties/${N.id}/payments${id}`;
    const pay = async (unit: string) => {
      const inv = await postInvoice(h, admin, N.id, unitBody(N.units[unit]!, [LINE]));
      expect(inv.status, JSON.stringify(inv.body)).toBe(201);
      const account = (await accountOf(h, N.id, N.units[unit]!))!.id;
      const res = await h.req('post', NP('/offline'), {
        token: admin,
        body: { accountId: account, mode: 'cash', amountMinor: 118_000, paymentDate: today() },
        headers: headers(newKey(h)),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return { invoiceId: inv.body.id as string, payment: res.body as { id: string; receipt: { id: string } } };
    };
    const one = await pay('G-1');
    const two = await pay('G-2');
    const change = async () => {
      const [row] = await sql<{ id: string; version: number }>(
        h,
        `SELECT id, version FROM receivables.collecting_entity WHERE property_id = $1 AND cancelled_at IS NULL
          ORDER BY effective_from DESC LIMIT 1`,
        [N.id],
      );
      return h.req('post', `/properties/${N.id}/collecting-entities`, {
        token: admin,
        body: {
          legalName: 'Reversal Gate Successor Trust',
          taxRegistration: newGstin(),
          bank: BANK,
          replacesEntityId: row!.id,
          replacesVersion: row!.version,
        },
        headers: { 'Idempotency-Key': newKey(h) },
      });
    };
    const ask = (paymentId: string) => requestReversal(admin, paymentId, { reason: 'Recorded twice' }, newKey(h), N.id);

    // A waiting request blocks a change (OQ-155, as an uncleared cheque does).
    const q1 = pending((await ask(one.payment.id)).body);
    const blocked = await change();
    expectDocumented('createCollectingEntity', blocked, 'blocked by a waiting reversal');
    expect([blocked.status, blocked.body.error.code, blocked.body.error.details]).toEqual([
      409,
      'ENTITY_CHANGE_BLOCKED',
      [{ blockers: ['reversal_pending'] }],
    ]);
    expect(
      (await reject(pm.accessToken, one.payment.id, q1.id, { version: q1.version, reason: 'No' }, N.id)).status,
    ).toBe(200);
    const scheduled = await change();
    expect(scheduled.status, JSON.stringify(scheduled.body)).toBe(201);

    // A change pending: the approval is refused, a rejection is not.
    const q2 = pending((await ask(one.payment.id)).body);
    const q3 = pending((await ask(two.payment.id)).body);
    const ledgerBefore = await countOf('ledger_entry', N.id);
    const refused = await approve(pm.accessToken, one.payment.id, q2.id, { version: q2.version }, newKey(h), N.id);
    expectDocumented('approvePaymentReversal', refused, 'pending change');
    expect([refused.status, refused.body.error.code]).toEqual([409, 'ENTITY_CHANGE_PENDING']);
    const rejectedPending = await reject(
      pm.accessToken,
      two.payment.id,
      q3.id,
      { version: q3.version, reason: 'No' },
      N.id,
    );
    expect(rejectedPending.status, JSON.stringify(rejectedPending.body)).toBe(200);
    expectDocumented('rejectPaymentReversal', rejectedPending, 'reject under a pending change');

    // The successor in force: the approval is INVALID_STATE entity_changed, a rejection still answers 200.
    h.clock.advanceMs(86_400_000);
    // The day on, the earlier access tokens have expired: sign the two in again.
    const pmNext = await freshToken(h, pm);
    const adminNext = await freshToken(h, a.admin);
    const changed = await approve(pmNext, one.payment.id, q2.id, { version: q2.version }, newKey(h), N.id);
    expectDocumented('approvePaymentReversal', changed, 'entity changed');
    expect([changed.status, changed.body.error.code, changed.body.error.details]).toEqual([
      409,
      'INVALID_STATE',
      [{ reason: 'entity_changed' }],
    ]);
    const rejectedChanged = await reject(
      pmNext,
      one.payment.id,
      q2.id,
      { version: q2.version, reason: 'Too late' },
      N.id,
    );
    expect(rejectedChanged.status, JSON.stringify(rejectedChanged.body)).toBe(200);

    // Nothing moved.
    expect(await countOf('ledger_entry', N.id)).toBe(ledgerBefore);
    for (const p of [one, two]) {
      const view = await h.get(NP(`/${p.payment.id}`), adminNext);
      expect(view.body).toMatchObject({ state: 'success', receipt: { state: 'issued' } });
      expect((await h.get(`/properties/${N.id}/invoices/${p.invoiceId}`, adminNext)).body).toMatchObject({
        status: 'paid',
      });
    }
    await expectBooks('posting gate', N.id);
  });
});
