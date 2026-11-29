import { CHEQUE_ALERT_EVENT_SCHEMAS, CHEQUE_EVENT_SCHEMAS, PaymentSucceededPayloadSchema } from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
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
 * I5 slice 3 fix pass over HTTP (PAY-04, PAY-05, BR-PAY-05, RCT-06, E2E-04, BR-MNY-04, API-07, OQ-119, OQ-126, OQ-127,
 * OQ-128, OQ-130, OQ-131, ADR-0007, ADR-0011; contract-tester gaps 1 to 4, architect m6, m7): the cheque-status codes the
 * contract documents, reached; the contract-tester probes (illegal steps, a waiting or rejected cheque, a bounce dated before
 * its deposit, a concurrent same-key record, a partial cheque with cash, two cheques on one invoice, a bounce charge with prior
 * advance); the consumer reads of provisional and bounced cheques; the waiver, the duplicate cheque warning, the replay and the
 * idempotent upload. Every answer against the documented statuses and codes. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let admin: string;
let P: string;
const units: Record<string, string> = {};

const PAY = (p: string) => `/properties/${p}/payments`;
const offline = (token: string | null, body: unknown, key: string = newKey(h), p = P) =>
  h.req('post', `${PAY(p)}/offline`, { token, body, headers: { 'Idempotency-Key': key } });
const chequeStatus = (token: string | null, id: string, body: unknown, key: string = newKey(h), p = P) =>
  h.req('post', `${PAY(p)}/${id}/cheque-status`, { token, body, headers: { 'Idempotency-Key': key } });
const today = () => todayIst(h);
const cheque = (accountId: string, over: Record<string, unknown> = {}) => ({
  accountId,
  mode: 'cheque',
  amountMinor: 50_000,
  paymentDate: today(),
  bankName: 'Synthetic Test Bank',
  chequeNumber: '000500',
  chequeDate: today(),
  ...over,
});
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const invoiceOf = async (id: string) => (await h.get(`/properties/${P}/invoices/${id}`, admin)).body;
const openInvoice = async (code: string) => {
  const res = await postInvoice(h, admin, P, unitBody(units[code]!, [LINE]));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
};

async function settings(patch: Record<string, unknown>) {
  const read = await h.get(`/properties/${P}/payment-settings`, admin);
  const res = await h.patch(`/properties/${P}/payment-settings`, admin, { version: read.body.version, ...patch });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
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
    expect(l!.b, `${label}: balance ${x.id}`).toBe(x.balance);
    expect(l!.a, `${label}: advance ${x.id}`).toBe(x.advance);
  }
}

/** A cheque recorded and deposited by the accountant; returns the deposited payment. */
async function deposited(account: string, over: Record<string, unknown> = {}) {
  const rec = await offline(a.accountant.accessToken, cheque(account, over));
  expect(rec.status, JSON.stringify(rec.body)).toBe(201);
  const dep = await chequeStatus(a.accountant.accessToken, rec.body.id, {
    version: rec.body.version,
    status: 'deposited',
    date: today(),
  });
  expect(dep.status, JSON.stringify(dep.body)).toBe(200);
  return dep.body;
}
const bounce = (p: { id: string; version: number }, extra: Record<string, unknown> = {}, key?: string) =>
  chequeStatus(
    a.accountant.accessToken,
    p.id,
    { version: p.version, status: 'bounced', date: today(), reason: 'Funds insufficient', ...extra },
    key,
  );

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower F' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = ['F-1', 'F-2', 'F-3', 'F-4', 'F-5', 'F-6', 'F-7', 'F-8', 'F-9'];
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower F,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Three Fix Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  for (const code of codes) await openInvoice(code);
  await settings({ creditOnReceipt: true });
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('contract-tester gap 1: the documented cheque-status codes are reached', () => {
  it('ORG-04: a property with billing switched off answers 403 MODULE_DISABLED', async () => {
    const p = await createProperty(h, admin, `Fix Modules ${h.ids.next().slice(-8)}`);
    const current = await h.get(`/properties/${p}`, admin);
    const off = await h.patch(`/properties/${p}/modules`, admin, {
      modules: { billing: false },
      version: current.body.version,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const res = await chequeStatus(
      admin,
      h.ids.next(),
      { version: 1, status: 'deposited', date: today() },
      newKey(h),
      p,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error.code).toBe('MODULE_DISABLED');
    expectDocumented('changeChequeStatus', res, 'module disabled');
  });

  it('ORG-07: an archived property answers 422 PROPERTY_ARCHIVED', async () => {
    const p = await createProperty(h, admin, `Fix Archived ${h.ids.next().slice(-8)}`);
    const archived = await h.post(`/properties/${p}/archive`, admin, { version: 1 });
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    const res = await chequeStatus(
      admin,
      h.ids.next(),
      { version: 1, status: 'deposited', date: today() },
      newKey(h),
      p,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error.code).toBe('PROPERTY_ARCHIVED');
    expectDocumented('changeChequeStatus', res, 'archived');
  });
});

describe('contract-tester probes', () => {
  it('ADR-0011: deposited twice and bounced after clearing are 409 INVALID_STATE', async () => {
    const dep = await deposited(await acct('F-1'), { chequeNumber: '000501' });
    const twice = await chequeStatus(a.accountant.accessToken, dep.id, {
      version: dep.version,
      status: 'deposited',
      date: today(),
    });
    expect(twice.status).toBe(409);
    expect(twice.body.error.code).toBe('INVALID_STATE');
    expectDocumented('changeChequeStatus', twice, 'deposited twice');
    const cleared = await chequeStatus(a.accountant.accessToken, dep.id, {
      version: dep.version,
      status: 'cleared',
      date: today(),
    });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    const after = await bounce(cleared.body);
    expect(after.status).toBe(409);
    expect(after.body.error.code).toBe('INVALID_STATE');
  });

  it('OQ-112: a waiting cheque and a rejected one have no cheque status (409 INVALID_STATE)', async () => {
    const old = '2025-01-01';
    const rec = await offline(
      a.accountant.accessToken,
      cheque(await acct('F-2'), { paymentDate: old, chequeDate: old, chequeNumber: '000502' }),
    );
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    expect(rec.body.state).toBe('pending_confirmation');
    const waiting = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: rec.body.version,
      status: 'deposited',
      date: today(),
    });
    expect(waiting.status).toBe(409);
    expectDocumented('changeChequeStatus', waiting, 'waiting');
    const rejected = await h.post(`${PAY(P)}/${rec.body.id}/reject`, a.pm.accessToken, {
      version: rec.body.version,
      reason: 'Back-dated in error',
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    const after = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: rejected.body.version,
      status: 'deposited',
      date: today(),
    });
    expect(after.status).toBe(409);
    expect(after.body.error.code).toBe('INVALID_STATE');
  });

  it('OQ-129: a bounce dated before the deposit date is 400 on date (validation only)', async () => {
    const yesterday = new Date(`${today()}T00:00:00Z`);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const y = yesterday.toISOString().slice(0, 10);
    const rec = await offline(
      a.accountant.accessToken,
      cheque(await acct('F-3'), { paymentDate: y, chequeDate: y, chequeNumber: '000503' }),
    );
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    const dep = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: rec.body.version,
      status: 'deposited',
      date: today(),
    });
    expect(dep.status).toBe(200);
    const res = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: dep.body.version,
      status: 'bounced',
      date: y,
      reason: 'Funds insufficient',
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error.details)).toContain('date');
    expectDocumented('changeChequeStatus', res, 'bounce before deposit');
  });

  it('ADR-0007: the same key sent twice at once records one cheque; the other answer is the replay or 409', async () => {
    const account = await acct('F-4');
    const body = cheque(account, { amountMinor: 1_000, chequeNumber: '000504' });
    const key = newKey(h);
    const [one, two] = await Promise.all([
      offline(a.accountant.accessToken, body, key),
      offline(a.accountant.accessToken, body, key),
    ]);
    for (const r of [one, two]) expectDocumented('recordOfflinePayment', r, 'same key');
    const statuses = [one.status, two.status].sort();
    expect([
      [201, 201],
      [201, 409],
    ]).toContainEqual(statuses);
    const [count] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment WHERE account_id = $1 AND cheque_number = '000504'`,
      [account],
    );
    expect(count!.n).toBe('1');
  });

  it('PAY-05 / ADR-0011: a cheque and cash on one invoice: the bounce leaves the cash, the invoice partially paid', async () => {
    const account = await acct('F-5');
    const [inv] = await sql<{ id: string }>(h, `SELECT id FROM receivables.invoice WHERE account_id = $1`, [account]);
    const dep = await deposited(account, { amountMinor: 50_000, chequeNumber: '000505' });
    const cash = await offline(a.accountant.accessToken, {
      accountId: account,
      mode: 'cash',
      amountMinor: 68_000,
      paymentDate: today(),
    });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    expect((await invoiceOf(inv!.id)).status).toBe('paid');
    const b = await bounce(dep);
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(await invoiceOf(inv!.id)).toMatchObject({ amountPaidMinor: 68_000 });
    await expectBooks('cheque and cash');
  });

  it('PAY-05: two cheques on one invoice: bouncing one leaves the other', async () => {
    const account = await acct('F-6');
    const [inv] = await sql<{ id: string }>(h, `SELECT id FROM receivables.invoice WHERE account_id = $1`, [account]);
    const first = await deposited(account, { amountMinor: 60_000, chequeNumber: '000506' });
    const second = await deposited(account, { amountMinor: 58_000, chequeNumber: '000507' });
    const b = await bounce(first);
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(await invoiceOf(inv!.id)).toMatchObject({ amountPaidMinor: 58_000 });
    const c = await chequeStatus(a.accountant.accessToken, second.id, {
      version: second.version,
      status: 'cleared',
      date: today(),
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    await expectBooks('two cheques');
  });

  it('OQ-103 / BIL-12: a bounce charge on an account with prior advance takes that advance; the bounce still reverses its own lot', async () => {
    const head = await h.post(`/properties/${P}/charge-heads`, admin, {
      name: 'Cheque bounce charge (fix)',
      taxRateBp: 0,
      hsnSac: '997212',
      ledgerCode: 'GL-4901',
      allocationPriority: 901,
    });
    expect(head.status, JSON.stringify(head.body)).toBe(201);
    await settings({ bounceChargeHeadId: head.body.id, bounceChargeMinor: 50_000 });
    const account = await acct('F-7');
    const cash = await offline(a.accountant.accessToken, {
      accountId: account,
      mode: 'cash',
      amountMinor: 200_000,
      paymentDate: today(),
    });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    const dep = await deposited(account, { amountMinor: 10_000, chequeNumber: '000508' });
    const b = await bounce(dep);
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const charge = b.body.cheque.history.at(-1);
    expect(charge.bounceChargeOutcome).toBe('charged');
    expect(await invoiceOf(charge.bounceChargeInvoiceId)).toMatchObject({ amountPaidMinor: 50_000 });
    await settings({ bounceChargeHeadId: null, bounceChargeMinor: null });
    await expectBooks('charge with advance');
  });
});

describe('OQ-131 / OQ-130 / OQ-128 the waiver, the duplicate warning and the events over HTTP', () => {
  it('OQ-131: waiveCharge on a bounce is recorded as waived; on a deposit it is 400', async () => {
    const head = await h.post(`/properties/${P}/charge-heads`, admin, {
      name: 'Cheque bounce charge (waived)',
      taxRateBp: 0,
      hsnSac: '997212',
      ledgerCode: 'GL-4902',
      allocationPriority: 902,
    });
    await settings({ bounceChargeHeadId: head.body.id, bounceChargeMinor: 50_000 });
    const rec = await offline(a.accountant.accessToken, cheque(await acct('F-8'), { chequeNumber: '000509' }));
    const bad = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: rec.body.version,
      status: 'deposited',
      date: today(),
      waiveCharge: true,
    });
    expect(bad.status).toBe(400);
    expectDocumented('changeChequeStatus', bad, 'waive on deposit');
    const dep = await chequeStatus(a.accountant.accessToken, rec.body.id, {
      version: rec.body.version,
      status: 'deposited',
      date: today(),
    });
    const b = await bounce(dep.body, { waiveCharge: true });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expectShape('Payment', b.body, 'waived');
    expect(b.body.cheque.history.at(-1)).toMatchObject({ bounceChargeOutcome: 'waived', bounceChargeInvoiceId: null });
    await settings({ bounceChargeHeadId: null, bounceChargeMinor: null });
  });

  it('OQ-130: a cheque of the same bank and number is recorded with a duplicateCheque warning', async () => {
    const account = await acct('F-9');
    const first = await offline(
      a.accountant.accessToken,
      cheque(account, { amountMinor: 1_000, chequeNumber: '000510' }),
    );
    const again = await offline(
      a.accountant.accessToken,
      cheque(account, { amountMinor: 1_000, chequeNumber: '000510', bankName: 'synthetic  test BANK' }),
    );
    expect(again.status).toBe(201);
    expectShape('Payment', again.body, 'duplicate cheque');
    expect(again.body.duplicateCheque).toEqual({ paymentIds: [first.body.id] });
  });

  it('OQ-128 / architect m7: every cheque event parses strictly; a replayed bounce returns the same body rebuilt', async () => {
    const dep = await deposited(await acct('F-9'), { amountMinor: 1_000, chequeNumber: '000511' });
    const key = newKey(h);
    const b = await bounce(dep, {}, key);
    expect(b.status).toBe(200);
    const again = await bounce(dep, {}, key);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(b.body);
    const events = await sql<{ type: string; payload: unknown }>(
      h,
      `SELECT type, payload FROM receivables.outbox_event WHERE aggregate_id = $1 ORDER BY id`,
      [dep.id],
    );
    const schemas: Record<string, { parse: (x: unknown) => unknown }> = {
      ...CHEQUE_EVENT_SCHEMAS,
      ...CHEQUE_ALERT_EVENT_SCHEMAS,
      'receivables.payment.succeeded.v1': PaymentSucceededPayloadSchema,
    };
    for (const e of events) expect(() => schemas[e.type]!.parse(e.payload), e.type).not.toThrow();
    const succeeded = events.find((e) => e.type === 'receivables.payment.succeeded.v1');
    expect(succeeded?.payload).toMatchObject({ realisation: 'subject_to_realisation' });
  });
});

describe('API-07 (contract-tester gap 4, architect m6) the instrument upload', () => {
  it('API-07: with an Idempotency-Key a repeat returns the same key; a record needs the uploaded photo', async () => {
    const key = newKey(h);
    const post = () =>
      h.req('post', `${PAY(P)}/instrument-uploads`, {
        token: a.accountant.accessToken,
        body: { contentType: 'image/png' },
        headers: { 'Idempotency-Key': key },
      });
    const one = await post();
    const two = await post();
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    expectDocumented('requestPaymentInstrumentUpload', two, 'repeat');
    expect(two.body.key).toBe(one.body.key);
    const account = await acct('F-9');
    const missing = await offline(
      a.accountant.accessToken,
      cheque(account, { amountMinor: 1_000, chequeNumber: '000512', instrumentUploadKey: one.body.key }),
    );
    expect(missing.status).toBe(400);
    expectDocumented('recordOfflinePayment', missing, 'photo not uploaded');
  });
});

describe('BR-ACC-02 (contract-tester gap 3) a consumer reads provisional and bounced cheques', () => {
  it('BR-ACC-02: /me/payments shows the received and the bounced cheque; /me/receipts their provisional and cancelled receipts', async () => {
    const header =
      'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
    const csv = [header, `Fix Resident,+919800000931,,en,,F-9,owner,2026-01-01,,yes`].join('\r\n') + '\r\n';
    expect((await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, csv)).status).toBe(200);
    await drainMemberInvitations(h);
    const accepted = await acceptInviteRaw(h, '+919800000931', { displayName: 'Fix Resident' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const resident = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
    const account = await acct('F-9');
    const held = await offline(
      a.accountant.accessToken,
      cheque(account, { amountMinor: 1_000, chequeNumber: '000513' }),
    );
    const gone = await deposited(account, { amountMinor: 1_000, chequeNumber: '000514' });
    expect((await bounce(gone)).status).toBe(200);
    const payments = await h.get('/me/payments', resident, { propertyId: P, limit: 50 });
    expect(payments.status, JSON.stringify(payments.body)).toBe(200);
    expectDocumented('listMyPayments', payments, 'me payments');
    const byId = new Map(payments.body.items.map((x: { id: string; state: string }) => [x.id, x.state]));
    expect(byId.get(held.body.id)).toBe('received');
    expect(byId.get(gone.id)).toBe('bounced');
    const receipts = await h.get('/me/receipts', resident, { propertyId: P, limit: 50 });
    expect(receipts.status).toBe(200);
    expectDocumented('listMyReceipts', receipts, 'me receipts');
    const states = new Map(
      receipts.body.items.map((x: { paymentId: string; state: string; watermark: string | null }) => [
        x.paymentId,
        [x.state, x.watermark],
      ]),
    );
    expect(states.get(held.body.id)).toEqual(['provisional', 'subject_to_realisation']);
    expect(states.get(gone.id)).toEqual(['cancelled', 'cancelled']);
    expect(JSON.stringify(payments.body)).not.toContain('000513');
  });
});
