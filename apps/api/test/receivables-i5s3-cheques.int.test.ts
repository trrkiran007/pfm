import { CHEQUE_EVENT_SCHEMAS, PaymentSucceededPayloadSchema, ReceiptIssuedPayloadSchema } from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';

/**
 * I5 slice 3 over HTTP (PAY-04, PAY-05, BR-PAY-05, RCT-02, RCT-06, E2E-04, BR-MNY-04, BR-MNY-05, OQ-05, OQ-103, OQ-119,
 * BR-ACC-01, NFR-08, ADR-0007, ADR-0008, ADR-0011): record a cheque, move it through deposited, cleared or bounced, the bounce
 * charge, the instrument upload. E2E-04 at API level with credit on receipt on and off. Every route: happy path, validation,
 * permission per role, tenant and property isolation (404 with one denial row), idempotent replay and key reuse, stale version
 * and illegal transition. Every answer is checked against the documented statuses and codes. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
const units: Record<string, string> = {};

const PAY = (p: string) => `/properties/${p}/payments`;
const offline = (token: string | null, body: unknown, key: string | null = newKey(h), p = P) =>
  h.req('post', `${PAY(p)}/offline`, { token, body, headers: key ? { 'Idempotency-Key': key } : {} });
const chequeStatus = (token: string | null, id: string, body: unknown, key: string | null = newKey(h), p = P) =>
  h.req('post', `${PAY(p)}/${id}/cheque-status`, { token, body, headers: key ? { 'Idempotency-Key': key } : {} });
// OQ-135 (owner ruling 2026-11-27): the upload requires an Idempotency-Key, so every call of the route sends a fresh one.
const upload = (token: string | null, body: unknown, p = P) =>
  h.req('post', `${PAY(p)}/instrument-uploads`, { token, body, headers: { 'Idempotency-Key': newKey(h) } });
const today = () => todayIst(h);
const cheque = (accountId: string, over: Record<string, unknown> = {}) => ({
  accountId,
  mode: 'cheque',
  amountMinor: 150_000,
  paymentDate: today(),
  bankName: 'Synthetic Test Bank',
  chequeNumber: '000123',
  chequeDate: today(),
  ...over,
});
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;

async function settings(patch: Record<string, unknown>) {
  const read = await h.get(`/properties/${P}/payment-settings`, admin);
  expect(read.status).toBe(200);
  const res = await h.patch(`/properties/${P}/payment-settings`, admin, { version: read.body.version, ...patch });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** BR-MNY-04 / BR-MNY-05: caches equal the ledger; receipt numbers distinct and gapless whatever their state. */
async function expectBooks(label: string) {
  const accounts = await sql<{ id: string; balance: string; advance: string }>(
    h,
    `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
      WHERE property_id = $1`,
    [P],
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
    [P],
  );
  for (const s of series) {
    expect(s.d, `${label}: receipt numbers distinct`).toBe(s.n);
    expect(s.mx ?? '0', `${label}: receipt numbers gapless`).toBe(s.n);
    expect(String(s.next), `${label}: next receipt number`).toBe(String(Number(s.n) + 1));
  }
}

const invoiceOf = async (id: string) => (await h.get(`/properties/${P}/invoices/${id}`, admin)).body;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower C' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['C-1', 'C-2', 'C-3', 'C-4', 'C-5'].map((c) => `${c},Flat,Tower C,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Three Cheques Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  for (const code of ['C-1', 'C-1', 'C-2', 'C-3', 'C-4', 'C-5'])
    await expectStatus(await postInvoice(h, admin, P, unitBody(units[code]!, [LINE])), 201);
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('E2E-04 / PAY-05 a cheque for two invoices bounces (API level)', () => {
  it('E2E-04 (credit on receipt on): record -> provisional receipt -> deposited -> bounced: allocations reversed, invoices reopened, receipt cancelled with its number, bounce charge invoiced, ledger equals cache, the audit log shows each step', async () => {
    const head = await h.post(`/properties/${P}/charge-heads`, admin, {
      name: 'Cheque bounce charge',
      taxRateBp: 0,
      hsnSac: '997212',
      ledgerCode: 'GL-4900',
      allocationPriority: 900,
    });
    expect(head.status, JSON.stringify(head.body)).toBe(201);
    await settings({ creditOnReceipt: true, bounceChargeHeadId: head.body.id, bounceChargeMinor: 50_000 });
    const account = await acct('C-1');
    const rec = await offline(a.accountant.accessToken, cheque(account, { amountMinor: 236_000 }));
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    expectDocumented('recordOfflinePayment', rec, 'record cheque');
    expectShape('Payment', rec.body, 'record cheque');
    expect(rec.body).toMatchObject({
      mode: 'cheque',
      state: 'received',
      allocatedMinor: 236_000,
      receipt: { state: 'provisional' },
      cheque: { number: '000123', creditOnReceipt: true },
    });
    const invoices = (rec.body.allocations as { invoiceId: string }[]).map((x) => x.invoiceId);
    expect(invoices).toHaveLength(2);
    for (const id of invoices) expect((await invoiceOf(id)).status).toBe('paid');
    const receipt = await h.get(`/properties/${P}/receipts/${rec.body.receipt.id}`, admin);
    expect(receipt.body).toMatchObject({ state: 'provisional', watermark: 'subject_to_realisation' });
    expectShape('Receipt', receipt.body, 'provisional receipt');

    const dep = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: rec.body.version,
      status: 'deposited',
      date: today(),
    });
    expect(dep.status, JSON.stringify(dep.body)).toBe(200);
    expectDocumented('changeChequeStatus', dep, 'deposited');
    const bounce = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: dep.body.version,
      status: 'bounced',
      date: today(),
      reason: 'Funds insufficient',
    });
    expect(bounce.status, JSON.stringify(bounce.body)).toBe(200);
    expectShape('Payment', bounce.body, 'bounced');
    expect(bounce.body).toMatchObject({
      state: 'bounced',
      allocations: [],
      allocatedMinor: 0,
      advanceMinor: 0,
      receipt: { id: rec.body.receipt.id, number: rec.body.receipt.number, state: 'cancelled' },
    });
    for (const id of invoices) expect(await invoiceOf(id)).toMatchObject({ status: 'posted', amountPaidMinor: 0 });
    const cancelled = await h.get(`/properties/${P}/receipts/${rec.body.receipt.id}`, admin);
    expect(cancelled.body).toMatchObject({
      state: 'cancelled',
      watermark: 'cancelled',
      number: rec.body.receipt.number,
    });
    const last = bounce.body.cheque.history.at(-1);
    expect(last).toMatchObject({ toState: 'bounced', bounceChargeOutcome: 'charged', reason: 'Funds insufficient' });
    const charge = await invoiceOf(last.bounceChargeInvoiceId);
    expect(charge).toMatchObject({ source: 'ad_hoc', totalMinor: 50_000, status: 'posted', accountId: account });
    const audit = await sql<{ action: string }>(
      h,
      `SELECT action FROM audit.audit_log WHERE entity_id = $1 ORDER BY occurred_at, id`,
      [rec.body.id],
    );
    expect(audit.map((x) => x.action)).toEqual([
      'receivables.payment.recorded',
      'receivables.payment.posted',
      'receivables.cheque.deposited',
      'receivables.cheque.bounced',
    ]);
    const receiptAudit = await sql<{ action: string }>(
      h,
      `SELECT action FROM audit.audit_log WHERE entity_id = $1 ORDER BY occurred_at, id`,
      [rec.body.receipt.id],
    );
    expect(receiptAudit.map((x) => x.action)).toEqual(['receivables.receipt.issued', 'receivables.receipt.cancelled']);
    await expectBooks('E2E-04 on');
  });

  it('E2E-04 (credit on receipt off): the invoices never showed paid; the bounce reverses the provisional allocations; receipt cancelled; charge invoiced; ledger equals cache', async () => {
    await settings({ creditOnReceipt: false });
    const account = await acct('C-2');
    const rec = await offline(
      a.accountant.accessToken,
      cheque(account, { amountMinor: 118_000, chequeNumber: '000124' }),
    );
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    expect(rec.body).toMatchObject({
      state: 'received',
      allocations: [{ amountMinor: 118_000, provisional: true }],
      cheque: { creditOnReceipt: false },
    });
    const inv = rec.body.allocations[0].invoiceId as string;
    expect(await invoiceOf(inv)).toMatchObject({ status: 'posted', amountPaidMinor: 0 });
    const dep = await chequeStatus(a.pm.accessToken, rec.body.id, {
      version: rec.body.version,
      status: 'deposited',
      date: today(),
    });
    expect(dep.status, JSON.stringify(dep.body)).toBe(200);
    const bounce = await chequeStatus(admin, rec.body.id, {
      version: dep.body.version,
      status: 'bounced',
      date: today(),
      reason: 'Signature mismatch',
    });
    expect(bounce.status, JSON.stringify(bounce.body)).toBe(200);
    expect(bounce.body).toMatchObject({ state: 'bounced', allocations: [], receipt: { state: 'cancelled' } });
    expect(await invoiceOf(inv)).toMatchObject({ status: 'posted', amountPaidMinor: 0 });
    expect(bounce.body.cheque.history.at(-1)).toMatchObject({ bounceChargeOutcome: 'charged' });
    await expectBooks('E2E-04 off');
  });

  it('OQ-05: with credit on receipt off a cleared cheque takes effect: the invoice is paid and the receipt issued', async () => {
    await settings({ creditOnReceipt: false });
    const account = await acct('C-3');
    const rec = await offline(
      a.accountant.accessToken,
      cheque(account, { amountMinor: 118_000, chequeNumber: '000125' }),
    );
    const dep = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: rec.body.version,
      status: 'deposited',
      date: today(),
    });
    const clear = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: dep.body.version,
      status: 'cleared',
      date: today(),
    });
    expect(clear.status, JSON.stringify(clear.body)).toBe(200);
    expectDocumented('changeChequeStatus', clear, 'cleared');
    expect(clear.body).toMatchObject({ state: 'cleared', receipt: { state: 'issued' }, allocatedMinor: 118_000 });
    expect(clear.body.allocations[0]).not.toHaveProperty('provisional');
    expect(await invoiceOf(rec.body.allocations[0].invoiceId)).toMatchObject({ status: 'paid' });
    const receipt = await h.get(`/properties/${P}/receipts/${rec.body.receipt.id}`, admin);
    expect(receipt.body.watermark).toBeNull();
    await expectBooks('cleared off');
  });

  it('ADR-0006: every cheque, payment and receipt event emitted parses against its schema; none carries a number, a bank or a reason', async () => {
    const events = await sql<{ type: string; payload: unknown }>(
      h,
      `SELECT type, payload FROM receivables.outbox_event WHERE property_id = $1 AND type IN
         ('receivables.payment.succeeded.v1', 'receivables.receipt.issued.v1', 'receivables.cheque.bounced.v1',
          'receivables.receipt.cancelled.v1')`,
      [P],
    );
    expect(events.filter((e) => e.type === 'receivables.cheque.bounced.v1')).toHaveLength(2);
    for (const e of events) {
      const schema =
        e.type === 'receivables.payment.succeeded.v1'
          ? PaymentSucceededPayloadSchema
          : e.type === 'receivables.receipt.issued.v1'
            ? ReceiptIssuedPayloadSchema
            : CHEQUE_EVENT_SCHEMAS[e.type as keyof typeof CHEQUE_EVENT_SCHEMAS];
      const parsed = schema.safeParse(e.payload);
      expect(parsed.success, `${e.type} ${JSON.stringify(parsed.success ? null : parsed.error.issues)}`).toBe(true);
    }
    expect(JSON.stringify(events)).not.toMatch(/Synthetic Test Bank|Funds insufficient|000123|RCT\//);
  });
});

describe('PAY-05 / BR-ACC-01 / ADR-0007 POST .../payments/{paymentId}/cheque-status', () => {
  async function received(
    code = 'C-4',
    number = `9${h.ids
      .next()
      .slice(-5)
      .replace(/[^0-9a-f]/g, '0')}`,
  ) {
    const res = await offline(
      a.accountant.accessToken,
      cheque(await acct(code), { amountMinor: 1_000, chequeNumber: number }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as { id: string; version: number };
  }

  it('PAY-05 validation: no key, a bad key, a bad status, an impossible or future date, a bounce without a reason, a reason on deposit, an unknown field, a malformed id are 400', async () => {
    const p = await received();
    const tomorrow = new Date(`${today()}T00:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const ok = { version: p.version, status: 'deposited', date: today() };
    const cases: [unknown, string | null, string, string?][] = [
      [ok, null, 'no key'],
      [ok, 'bad key!', 'bad key'],
      [{ ...ok, status: 'received' }, newKey(h), 'status received'],
      [{ ...ok, date: '2026-02-30' }, newKey(h), 'impossible date'],
      [{ ...ok, date: tomorrow.toISOString().slice(0, 10) }, newKey(h), 'future date'],
      [{ ...ok, status: 'bounced' }, newKey(h), 'bounce without a reason'],
      [{ ...ok, reason: 'Paid in' }, newKey(h), 'reason on deposit'],
      [{ ...ok, surprise: true }, newKey(h), 'unknown field'],
      [ok, newKey(h), 'malformed id', 'not-a-uuid'],
    ];
    for (const [body, key, label, id] of cases) {
      const res = await chequeStatus(a.accountant.accessToken, id ?? p.id, body, key);
      expect(res.status, `${label} ${JSON.stringify(res.body)}`).toBe(400);
      expectDocumented('changeChequeStatus', res, label);
    }
  });

  it('BR-ACC-01: front desk, an auditor and a consumer are 403; a property manager and the tenant administrator may change it', async () => {
    const p = await received();
    for (const token of [a.frontDesk.accessToken, a.auditor.accessToken, a.consumer.accessToken]) {
      const res = await chequeStatus(token, p.id, { version: p.version, status: 'deposited', date: today() });
      expect(res.status).toBe(403);
      expectDocumented('changeChequeStatus', res, 'forbidden');
    }
    const pm = await chequeStatus(a.pm.accessToken, p.id, { version: p.version, status: 'deposited', date: today() });
    expect(pm.status, JSON.stringify(pm.body)).toBe(200);
    const ta = await chequeStatus(admin, p.id, { version: pm.body.version, status: 'cleared', date: today() });
    expect(ta.status, JSON.stringify(ta.body)).toBe(200);
  });

  it('@isolation NFR-08: another tenant, another property of the tenant and an unknown id are 404 with one denial row each', async () => {
    const p = await received();
    const before = Number((await denialRows(h, p.id))[0]!.n);
    const foreign = await chequeStatus(b.admin.accessToken, p.id, {
      version: p.version,
      status: 'deposited',
      date: today(),
    });
    expect(foreign.status).toBe(404);
    expectDocumented('changeChequeStatus', foreign, 'foreign tenant');
    const otherProperty = await chequeStatus(
      admin,
      p.id,
      { version: p.version, status: 'deposited', date: today() },
      newKey(h),
      a.p2,
    );
    expect(otherProperty.status).toBe(404);
    expect(Number((await denialRows(h, p.id))[0]!.n) - before).toBe(2);
    const missing = '0196f7aa-0000-7000-8000-00000000beef';
    const unknown = await chequeStatus(a.accountant.accessToken, missing, {
      version: 1,
      status: 'deposited',
      date: today(),
    });
    expect(unknown.status).toBe(404);
    expect(Number((await denialRows(h, missing))[0]!.n)).toBe(1);
    const read = await h.get(`${PAY(P)}/${p.id}`, admin);
    expect(read.body.state).toBe('received');
  });

  it('ADR-0007: a replay answers the first body and writes nothing; the same key with another body is 422', async () => {
    const p = await received();
    const key = newKey(h);
    const body = { version: p.version, status: 'deposited', date: today() };
    const first = await chequeStatus(a.accountant.accessToken, p.id, body, key);
    expect(first.status).toBe(200);
    const again = await chequeStatus(a.accountant.accessToken, p.id, body, key);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    const [history] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment_status_change WHERE payment_id = $1`,
      [p.id],
    );
    expect(history!.n).toBe('2');
    const reused = await chequeStatus(a.accountant.accessToken, p.id, { ...body, status: 'cleared' }, key);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expectDocumented('changeChequeStatus', reused, 'reused');
  });

  it('ADR-0011: a stale version is 409 VERSION_CONFLICT; received -> cleared and a cash payment are 409 INVALID_STATE', async () => {
    const p = await received();
    const stale = await chequeStatus(a.accountant.accessToken, p.id, {
      version: p.version + 5,
      status: 'deposited',
      date: today(),
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const illegal = await chequeStatus(a.accountant.accessToken, p.id, {
      version: p.version,
      status: 'cleared',
      date: today(),
    });
    expect(illegal.status).toBe(409);
    expect(illegal.body.error.code).toBe('INVALID_STATE');
    expectDocumented('changeChequeStatus', illegal, 'illegal');
    const cash = await offline(a.accountant.accessToken, {
      accountId: await acct('C-4'),
      mode: 'cash',
      amountMinor: 1_000,
      paymentDate: today(),
    });
    const notCheque = await chequeStatus(a.accountant.accessToken, cash.body.id, {
      version: cash.body.version,
      status: 'deposited',
      date: today(),
    });
    expect(notCheque.status).toBe(409);
    expect(notCheque.body.error.code).toBe('INVALID_STATE');
  });

  it('@concurrency PAY-05: two status changes at once: one is 200, the other 409, and the history has one step', async () => {
    const p = await received();
    const [x, y] = await Promise.all([
      chequeStatus(a.accountant.accessToken, p.id, { version: p.version, status: 'deposited', date: today() }),
      chequeStatus(a.pm.accessToken, p.id, { version: p.version, status: 'deposited', date: today() }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    const [history] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment_status_change WHERE payment_id = $1`,
      [p.id],
    );
    expect(history!.n).toBe('2');
    await expectBooks('concurrent status');
  });
});

describe('PAY-04 / OQ-105 / OQ-119 recording a cheque and its instrument photo', () => {
  it('OQ-105: front desk may not record a cheque (403); a cheque without its number, date or bank is 400', async () => {
    const account = await acct('C-5');
    const fd = await offline(a.frontDesk.accessToken, cheque(account));
    expect(fd.status).toBe(403);
    expectDocumented('recordOfflinePayment', fd, 'front desk cheque');
    for (const over of [
      { chequeNumber: null },
      { chequeDate: undefined },
      { bankName: null },
      { chequeNumber: '12 3' },
    ]) {
      const res = await offline(a.accountant.accessToken, cheque(account, over));
      expect(res.status, JSON.stringify(over)).toBe(400);
      expectDocumented('recordOfflinePayment', res, JSON.stringify(over));
    }
  });

  it('OQ-119: the upload route signs a key for this property (201); the key is accepted once; another key or a second use is 400', async () => {
    const res = await upload(a.frontDesk.accessToken, { contentType: 'image/jpeg' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expectDocumented('requestPaymentInstrumentUpload', res, 'upload');
    expectShape('PaymentInstrumentUpload', res.body, 'upload');
    expect(res.body.key).toMatch(new RegExp(`^receivables/${a.tenantId}/${P}/instruments/[0-9a-f-]{36}$`));
    expect(res.body.maxBytes).toBe(5 * 1024 * 1024);
    // Fix pass (architect m6): a record checks the stored photo, so the client's upload is played into the fake store.
    h.uploads.stored(res.body.key, { contentType: 'image/jpeg', sizeBytes: 1_024 });
    const account = await acct('C-5');
    const rec = await offline(
      a.accountant.accessToken,
      cheque(account, { amountMinor: 1_000, instrumentUploadKey: res.body.key }),
    );
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    expect(rec.body.instrumentUploadKey).toBe(res.body.key);
    const again = await offline(
      a.accountant.accessToken,
      cheque(account, { amountMinor: 1_000, instrumentUploadKey: res.body.key }),
    );
    expect(again.status).toBe(400);
    const forged = await offline(
      a.accountant.accessToken,
      cheque(account, {
        amountMinor: 1_000,
        instrumentUploadKey: `receivables/${a.tenantId}/${P}/instruments/${h.ids.next()}`,
      }),
    );
    expect(forged.status).toBe(400);
    expectDocumented('recordOfflinePayment', forged, 'forged key');
  });

  it('OQ-119 / BR-ACC-01: an auditor and a consumer are 403, a GIF is 400, another tenant is 404', async () => {
    for (const token of [a.auditor.accessToken, a.consumer.accessToken]) {
      const res = await upload(token, { contentType: 'image/png' });
      expect(res.status).toBe(403);
      expectDocumented('requestPaymentInstrumentUpload', res, 'forbidden');
    }
    const gif = await upload(a.accountant.accessToken, { contentType: 'image/gif' });
    expect(gif.status).toBe(400);
    expectDocumented('requestPaymentInstrumentUpload', gif, 'gif');
    const foreign = await upload(b.admin.accessToken, { contentType: 'image/png' });
    expect(foreign.status).toBe(404);
    expectDocumented('requestPaymentInstrumentUpload', foreign, 'foreign');
  });

  it('@isolation OQ-119: a key issued for another property of the tenant is 400 here', async () => {
    const other = await upload(admin, { contentType: 'application/pdf' }, a.p2);
    expect(other.status, JSON.stringify(other.body)).toBe(201);
    const res = await offline(
      a.accountant.accessToken,
      cheque(await acct('C-5'), { amountMinor: 1_000, instrumentUploadKey: other.body.key }),
    );
    expect(res.status).toBe(400);
  });
});

describe('PAY-05 the cheque register and the receipt watermark (reads)', () => {
  it('PAY-05: GET .../payments?mode=cheque lists cheques only with their history; a state filter combines; the detail shows the cheque block', async () => {
    const list = await h.get(`${PAY(P)}?mode=cheque&limit=100`, a.accountant.accessToken);
    expect(list.status).toBe(200);
    expectDocumented('listPayments', list, 'register');
    expect(list.body.items.length).toBeGreaterThan(3);
    for (const p of list.body.items) {
      expect(p.mode).toBe('cheque');
      expect(p.cheque.history.length).toBeGreaterThan(0);
    }
    const bounced = await h.get(`${PAY(P)}?mode=cheque&state=bounced`, a.accountant.accessToken);
    expect(bounced.body.items.length).toBe(2);
    const cash = await h.get(`${PAY(P)}?mode=cash`, a.accountant.accessToken);
    for (const p of cash.body.items) expect(p.cheque).toBeNull();
    const bad = await h.get(`${PAY(P)}?mode=barter`, a.accountant.accessToken);
    expect(bad.status).toBe(400);
    const receipts = await h.get(`/properties/${P}/receipts?state=cancelled`, a.accountant.accessToken);
    expect(receipts.body.items.map((r: { watermark: string }) => r.watermark)).toEqual(['cancelled', 'cancelled']);
  });
});
