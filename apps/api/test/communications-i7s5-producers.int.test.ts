import {
  PAYMENT_CONFIRMATION_REQUESTED_V1,
  PAYMENT_REVERSAL_REQUESTED_V1,
  STAFF_PAYMENT_EVENT_SCHEMAS,
} from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';

/**
 * I7 slice 5 over HTTP (OQ-332, BR-PAY-06, BR-PAY-07, PAY-07; ADR-0006): the two additive receivables events the staff notices
 * hang off are written in the transaction of the state change. A payment recorded `pending_confirmation` writes
 * `payment.confirmation-requested.v1` with the approvals it needs; a payment recorded `success` writes none; a reversal request
 * writes `payment.reversal-requested.v1` (never the reason); a refused request writes nothing. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let admin: string;
let P: string;
const units: Record<string, string> = {};
const PAY = (p: string) => `/properties/${p}/payments`;
const offline = (token: string, body: unknown) =>
  h.req('post', `${PAY(P)}/offline`, { token, body, headers: { 'Idempotency-Key': newKey(h) } });
const cash = (accountId: string, o: { amountMinor?: number; paymentDate?: string } = {}) => ({
  accountId,
  mode: 'cash',
  amountMinor: o.amountMinor ?? 118_000,
  paymentDate: o.paymentDate ?? todayIst(h),
});
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const eventsOf = (paymentId: string, type: string) =>
  sql<{ type: string; payload: Record<string, unknown>; property_id: string; aggregate_id: string }>(
    h,
    `SELECT type, payload, property_id, aggregate_id FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2`,
    [paymentId, type],
  );

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower N' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = ['N-1', 'N-2', 'N-3', 'N-4'];
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower N,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Five Notice Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  for (const c of codes) expect((await postInvoice(h, admin, P, unitBody(units[c]!, [LINE]))).status).toBe(201);
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('OQ-332 receivables.payment.confirmation-requested.v1', () => {
  it('BR-PAY-06 / OQ-332: a back-dated payment recorded pending writes the event (ids, paise, date, approvals) in its transaction', async () => {
    const back = new Date(Date.parse(`${todayIst(h)}T00:00:00Z`) - 40 * 86_400_000).toISOString().slice(0, 10);
    const res = await offline(a.accountant.accessToken, cash(await acct('N-1'), { paymentDate: back }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.state).toBe('pending_confirmation');
    const events = await eventsOf(res.body.id, PAYMENT_CONFIRMATION_REQUESTED_V1);
    expect(events).toHaveLength(1);
    expect(events[0]!.property_id).toBe(P);
    expect(events[0]!.payload).toEqual({
      paymentId: res.body.id,
      accountId: await acct('N-1'),
      mode: 'cash',
      amountMinor: '118000',
      paymentDate: back,
      approvals: ['backdate'],
    });
    expect(STAFF_PAYMENT_EVENT_SCHEMAS[PAYMENT_CONFIRMATION_REQUESTED_V1].safeParse(events[0]!.payload).success).toBe(
      true,
    );
  });

  it('BR-PAY-07 / OQ-332: front-desk cash above the limit names the cash_limit approval', async () => {
    const res = await offline(a.frontDesk.accessToken, cash(await acct('N-2'), { amountMinor: 2_000_001 }));
    expect(res.body.state).toBe('pending_confirmation');
    const [e] = await eventsOf(res.body.id, PAYMENT_CONFIRMATION_REQUESTED_V1);
    expect(e?.payload.approvals).toEqual(['cash_limit']);
  });

  it('OQ-332: a payment recorded success writes no confirmation request', async () => {
    const res = await offline(a.accountant.accessToken, cash(await acct('N-3')));
    expect(res.body.state).toBe('success');
    expect(await eventsOf(res.body.id, PAYMENT_CONFIRMATION_REQUESTED_V1)).toEqual([]);
  });
});

describe('OQ-332 receivables.payment.reversal-requested.v1', () => {
  it('PAY-07 / OQ-332: a reversal request writes the event with the request id and never the reason; a refused one writes none', async () => {
    const paid = await offline(a.accountant.accessToken, cash(await acct('N-4')));
    expect(paid.body.state).toBe('success');
    const refused = await h.req('post', `${PAY(P)}/${paid.body.id}/reversal-requests`, {
      token: a.accountant.accessToken,
      body: { reason: '' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(refused.status).toBe(400);
    expect(await eventsOf(paid.body.id, PAYMENT_REVERSAL_REQUESTED_V1)).toEqual([]);
    const asked = await h.req('post', `${PAY(P)}/${paid.body.id}/reversal-requests`, {
      token: a.accountant.accessToken,
      body: { reason: 'Synthetic wrong flat' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const request = (asked.body.reversalRequests as { id: string; state: string }[]).find(
      (r) => r.state === 'pending',
    )!;
    const events = await eventsOf(paid.body.id, PAYMENT_REVERSAL_REQUESTED_V1);
    expect(events.map((e) => e.payload)).toEqual([
      { paymentId: paid.body.id, requestId: request.id, accountId: await acct('N-4'), amountMinor: '118000' },
    ]);
    expect(JSON.stringify(events)).not.toContain('Synthetic wrong flat');
    expect(STAFF_PAYMENT_EVENT_SCHEMAS[PAYMENT_REVERSAL_REQUESTED_V1].safeParse(events[0]!.payload).success).toBe(true);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-07 / OQ-332 a payment needing both approvals (mutation review)', () => {
  it('OQ-07 / OQ-332: front-desk cash above the limit and back-dated names both approvals in the event (P05)', async () => {
    const back = new Date(Date.parse(`${todayIst(h)}T00:00:00Z`) - 40 * 86_400_000).toISOString().slice(0, 10);
    const res = await offline(
      a.frontDesk.accessToken,
      cash(await acct('N-2'), { amountMinor: 2_000_002, paymentDate: back }),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.state).toBe('pending_confirmation');
    const [e] = await eventsOf(res.body.id, PAYMENT_CONFIRMATION_REQUESTED_V1);
    expect([...(e?.payload.approvals as string[])].sort()).toEqual(['backdate', 'cash_limit']);
  });
});
