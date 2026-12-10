import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import {
  BANK,
  LINE,
  makeProperty,
  newGstin,
  newKey,
  postInvoice,
  sql,
  unitBody,
  type PropertyFixture,
} from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 0 fix over HTTP (OQ-183, BR-ACC-01, BR-ACC-02, NFR-08, ORG-04; contract-tester gaps): `GET /me/payments/{paymentId}`
 * for the resident's own member-account payment, an ex-occupant (404, one denial row, absent from the list), a consumer of two
 * properties (each payment only with its own propertyId, one denial row per refused call), and 403 MODULE_DISABLED with the
 * property's billing switched off. Every answer against the documented statuses and codes. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let admin: string;
let P: string;
let Q: PropertyFixture;
let resident: string;
let residentMemberId: string;
let neighbour: string;
let former: string;
let dual: string;
const units: Record<string, string> = {};
const DUAL_MOBILE = '+919800000984';
const today = () => todayIst(h);
const mine = (token: string | null, id: string, query: Record<string, string> = { propertyId: P }) =>
  h.get(`/me/payments/${id}`, token, query);
const acct = async (code: string) => (await accountOf(h, P, units[code]!))!.id;
const denials = async (id: string) => Number((await denialRows(h, id))[0]!.n);

async function importInto(prop: string, mobile: string, unitCode: string, name: string) {
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,2026-01-01,,yes`].join('\r\n') + '\r\n';
  const res = await csvPost(h, `/properties/${prop}/members/import?invite=true`, admin, csv);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await drainMemberInvitations(h);
}

async function consumerFor(mobile: string, unitCode: string, name: string) {
  await importInto(P, mobile, unitCode, name);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return {
    token: await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P }),
    userId: accepted.body.userId as string,
  };
}

/** A posted cash payment recorded by the tenant administrator on an account of the property. */
async function cashOn(prop: string, accountId: string, amountMinor = 1_000) {
  const res = await h.req('post', `/properties/${prop}/payments/offline`, {
    token: admin,
    body: { accountId, mode: 'cash', amountMinor, paymentDate: today() },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; state: string };
}

async function listedIds(token: string, prop: string): Promise<string[]> {
  const list = await h.get('/me/payments', token, { propertyId: prop, limit: 100 });
  expect(list.status, JSON.stringify(list.body)).toBe(200);
  return (list.body.items as { id: string }[]).map((x) => x.id);
}

beforeAll(async () => {
  h = await startHarness({ listen: true });
  w = await buildWorld(h);
  a = w.alpha;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower F' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['F-1', 'F-2', 'F-3', 'F-4'].map((c) => `${c},Flat,Tower F,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Zero Fix Payments Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  for (const code of ['F-1', 'F-2', 'F-3', 'F-4']) {
    const inv = await postInvoice(h, admin, P, unitBody(units[code]!, [LINE]));
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  }
  const r = await consumerFor('+919800000981', 'F-1', 'Fix Resident');
  resident = r.token;
  residentMemberId = (
    await sql<{ id: string }>(h, `SELECT id FROM residency.member WHERE property_id = $1 AND user_id = $2`, [
      P,
      r.userId,
    ])
  )[0]!.id;
  neighbour = (await consumerFor('+919800000982', 'F-2', 'Fix Neighbour')).token;
  const f = await consumerFor('+919800000983', 'F-3', 'Fix Former');
  former = f.token;
  // MEM-06: the former occupant moved out of F-3.
  const occ = await sql<{ id: string; version: number }>(
    h,
    `SELECT o.id, o.version FROM residency.occupancy o JOIN residency.member m ON m.id = o.member_id
      WHERE m.user_id = $1 AND m.property_id = $2`,
    [f.userId, P],
  );
  await expectStatus(
    await h.post(`/properties/${P}/occupancies/${occ[0]!.id}/end`, admin, {
      endDate: '2026-06-30',
      version: occ[0]!.version,
    }),
    200,
  );
  // A second property of the tenant; the dual consumer occupies F-4 in P and Q-001 in Q.
  Q = await makeProperty(h, admin, 'Fix Second', { unitCodes: ['Q-001'] });
  expect((await postInvoice(h, admin, Q.id, unitBody(Q.units['Q-001']!, [LINE]))).status).toBe(201);
  await consumerFor(DUAL_MOBILE, 'F-4', 'Fix Dual');
  await importInto(Q.id, DUAL_MOBILE, 'Q-001', 'Fix Dual');
  const again = await acceptInviteRaw(h, DUAL_MOBILE, { displayName: 'Fix Dual' });
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  dual = await switchTo(h, again.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('OQ-183 / BR-ACC-02 the resident’s own member-account payment', () => {
  it('OQ-183 / BR-ACC-02: a payment on the resident’s member account (not a unit account) is theirs: 200 in the list’s shape, no denial row', async () => {
    const inv = await postInvoice(h, admin, P, { target: { memberId: residentMemberId }, lines: [LINE] });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const accountId = (await h.get(`/properties/${P}/invoices/${inv.body.id as string}`, admin)).body
      .accountId as string;
    expect(accountId).not.toBe(await acct('F-1'));
    const paid = await cashOn(P, accountId, 2_000);
    const res = await mine(resident, paid.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented('getMyPayment', res, 'member account');
    expectShape('ConsumerPayment', res.body, 'member account');
    expect(res.body).toMatchObject({ id: paid.id, accountId, propertyId: P, state: 'success', amountMinor: 2_000 });
    const listed = (
      (await h.get('/me/payments', resident, { propertyId: P, limit: 100 })).body.items as Record<string, unknown>[]
    ).find((x) => x.id === paid.id);
    expect(res.body).toEqual(listed);
    expect(await denials(paid.id)).toBe(0);
  });

  it('@isolation BR-ACC-01: the member-account payment is 404 to the neighbour, the ex-occupant and the dual consumer, one denial row each', async () => {
    const inv = await postInvoice(h, admin, P, { target: { memberId: residentMemberId }, lines: [LINE] });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const accountId = (await h.get(`/properties/${P}/invoices/${inv.body.id as string}`, admin)).body
      .accountId as string;
    const paid = await cashOn(P, accountId);
    for (const [label, token] of [
      ['neighbour', neighbour],
      ['former occupant', former],
      ['dual consumer', dual],
    ] as const) {
      const before = await denials(paid.id);
      const res = await mine(token, paid.id);
      expect(res.status, label).toBe(404);
      expectDocumented('getMyPayment', res, label);
      expect((await denials(paid.id)) - before, label).toBe(1);
    }
  });
});

describe('OQ-183 / NFR-08 an ex-occupant', () => {
  it('@isolation BR-ACC-01 / MEM-06: a payment on the unit the member moved out of is 404 with exactly one denial row and absent from their list', async () => {
    const paid = await cashOn(P, await acct('F-3'));
    const before = await denials(paid.id);
    const res = await mine(former, paid.id);
    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expectDocumented('getMyPayment', res, 'ex-occupant');
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect((await denials(paid.id)) - before).toBe(1);
    expect(await listedIds(former, P)).not.toContain(paid.id);
  });
});

describe('OQ-183 / NFR-08 a consumer of two properties', () => {
  let qPay: string;
  let pPay: string;
  beforeAll(async () => {
    qPay = (await cashOn(Q.id, (await accountOf(h, Q.id, Q.units['Q-001']!))!.id)).id;
    pPay = (await cashOn(P, await acct('F-4'))).id;
  }, 120_000);

  it('OQ-183 / BR-ACC-02: each of the dual consumer’s payments is 200 with its own propertyId, no denial row', async () => {
    const q = await mine(dual, qPay, { propertyId: Q.id });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expectDocumented('getMyPayment', q, 'dual Q');
    expect(q.body.propertyId).toBe(Q.id);
    const p = await mine(dual, pPay, { propertyId: P });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.propertyId).toBe(P);
    expect(await denials(qPay)).toBe(0);
    expect(await denials(pPay)).toBe(0);
  });

  it('@isolation BR-ACC-01: the Q payment named with P, or with the active property P, is 404 with one denial row per call', async () => {
    const before = await denials(qPay);
    const queries: Record<string, string>[] = [{ propertyId: P }, {}];
    for (const query of queries) {
      const res = await mine(dual, qPay, query);
      expect(res.status, JSON.stringify(query)).toBe(404);
      expectDocumented('getMyPayment', res, `Q payment ${JSON.stringify(query)}`);
    }
    expect((await denials(qPay)) - before).toBe(2);
  });

  it('@isolation BR-ACC-01: the P payment named with Q is 404 with one denial row', async () => {
    const before = await denials(pPay);
    const res = await mine(dual, pPay, { propertyId: Q.id });
    expect(res.status).toBe(404);
    expectDocumented('getMyPayment', res, 'P payment via Q');
    expect((await denials(pPay)) - before).toBe(1);
  });

  it('ORG-04: with the billing module of Q switched off the read under Q is 403 MODULE_DISABLED; P is unaffected', async () => {
    const current = await h.get(`/properties/${Q.id}`, admin);
    const off = await h.patch(`/properties/${Q.id}/modules`, admin, {
      modules: { billing: false },
      version: current.body.version,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const res = await mine(dual, qPay, { propertyId: Q.id });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.body.error.code).toBe('MODULE_DISABLED');
    expectDocumented('getMyPayment', res, 'billing off');
    expect((await mine(dual, pPay, { propertyId: P })).status).toBe(200);
  });
});
