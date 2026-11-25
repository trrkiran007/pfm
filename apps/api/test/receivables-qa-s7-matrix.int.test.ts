import { invoicePdfKey } from '@propsquare/application-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import type { Body } from './support/registry';
import { LINE, makeProperty, newKey, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * Independent contract-tester probes, I4 slice 7 (BR-ACC-02, OQ-78, BR-ACC-01, ADR-0008, API-07, BIL-07, BIL-13).
 * The matrix: every /me route against every kind of caller, each cell an exact status (never a set), and every refused
 * request writes exactly one `access.denied` audit row. Expectations come from CLAUDE.md sections 8 and 11 and I4.md
 * "Endpoints" (Consumer rows) and the slice 7 briefs: a consumer sees a unit account only while holding an active occupancy
 * of that unit, their own member account always, and anything else (another unit, a former occupancy, another tenant) is 404.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let staff: string;
let P: PropertyFixture;
const MOBILE = {
  current: '+919800007101',
  second: '+919800007102',
  former: '+919800007103',
  other: '+919800007104',
  future: '+919800007105',
};
type Caller = { token: string; memberId: string };
let current: Caller;
let second: Caller;
let former: Caller;
let otherUnit: Caller;
let future: Caller;
let otherTenant: string;
let unitAcct: string; // account of C-1
let otherAcct: string; // account of C-2
let memberAcct: string; // member account of `current`
let unitInv: string; // invoice on C-1
let otherInv: string; // invoice on C-2
let memberInv: string; // invoice on current's member account
let exportId: string; // export of C-1's account requested by `current`
let memberExportId: string;
const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';

async function memberIdOf(propertyId: string, userId: string): Promise<string> {
  const r = await h.db.superPool.query<{ id: string }>(
    `SELECT id FROM residency.member WHERE property_id = $1 AND user_id = $2`,
    [propertyId, userId],
  );
  return r.rows[0]!.id;
}

async function consumerFor(
  mobile: string,
  unit: string,
  o: { start?: string; primary?: boolean } = {},
): Promise<Caller> {
  const row = `Resident ${mobile.slice(-4)},${mobile},,en,,${unit},owner,${o.start ?? '2026-01-01'},,${o.primary === false ? 'no' : 'yes'}`;
  expect(
    (await csvPost(h, `/properties/${P.id}/members/import?invite=true`, staff, [HEADER, row].join('\r\n') + '\r\n'))
      .status,
  ).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: `Resident ${mobile.slice(-4)}` });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  const tok = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id });
  return { token: tok, memberId: await memberIdOf(P.id, accepted.body.userId as string) };
}

const deniedRows = async () =>
  Number(
    (await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied'`))[0]!
      .n,
  );

async function renderInvoicePdf(id: string): Promise<string> {
  const key = invoicePdfKey(a.tenantId, P.id, id);
  await h.db.superPool.query('UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1', [id, key]);
  return key;
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  staff = await freshToken(h, a.admin);
  P = await makeProperty(h, staff, 'QA S7 Matrix', { unitCodes: ['M-1', 'M-2'] });
  unitInv = (await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['M-1']!, [LINE])), 201))
    .id as string;
  otherInv = (await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['M-2']!, [LINE])), 201))
    .id as string;
  unitAcct = (await accountOf(h, P.id, P.units['M-1']!))!.id;
  otherAcct = (await accountOf(h, P.id, P.units['M-2']!))!.id;
  current = await consumerFor(MOBILE.current, 'M-1');
  second = await consumerFor(MOBILE.second, 'M-1', { primary: false });
  former = await consumerFor(MOBILE.former, 'M-1', { primary: false });
  otherUnit = await consumerFor(MOBILE.other, 'M-2');
  future = await consumerFor(MOBILE.future, 'M-1', { start: '2099-01-01', primary: false });
  const occ = await sql<{ id: string; version: number }>(
    h,
    `SELECT id, version FROM residency.occupancy WHERE member_id = $1`,
    [former.memberId],
  );
  await expectStatus(
    await h.post(`/properties/${P.id}/occupancies/${occ[0]!.id}/end`, staff, {
      endDate: '2026-06-30',
      version: occ[0]!.version,
    }),
    200,
  );
  memberInv = (
    await expectStatus(
      await postInvoice(h, staff, P.id, { target: { memberId: current.memberId }, lines: [LINE] }),
      201,
    )
  ).id as string;
  memberAcct = (await h.get(`/properties/${P.id}/invoices/${memberInv}`, staff)).body.accountId as string;
  otherTenant = await freshToken(h, b.consumer);
  const q = { propertyId: P.id };
  const body = { from: '2026-01-01', to: '2026-12-31' };
  const e1 = await h.req('post', `/me/accounts/${unitAcct}/statement-exports?propertyId=${P.id}`, {
    token: current.token,
    body,
    headers: { 'Idempotency-Key': newKey(h) },
  });
  exportId = (await expectStatus(e1, 201)).id as string;
  const e2 = await h.req('post', `/me/accounts/${memberAcct}/statement-exports?propertyId=${P.id}`, {
    token: current.token,
    body,
    headers: { 'Idempotency-Key': newKey(h) },
  });
  memberExportId = (await expectStatus(e2, 201)).id as string;
  expect(q.propertyId).toBe(P.id);
}, 900_000);

afterAll(async () => {
  await h?.close();
});

type Cell = { name: string; call: (c: string | null) => Promise<{ status: number; body: Body }>; allowed: number };
const Q = () => ({ propertyId: P.id });
const RANGE = () => ({ propertyId: P.id, from: '2026-01-01', to: '2026-12-31' });
const body = { from: '2026-01-01', to: '2026-12-31' };

/** Every by-id /me route for the unit account C-1 and its invoice; `allowed` is the status a permitted caller gets. */
function unitRoutes(): Cell[] {
  const post = (path: string) => (t: string | null) =>
    h.req('post', `${path}?propertyId=${P.id}`, { token: t, body, headers: { 'Idempotency-Key': newKey(h) } }) as Body;
  return [
    { name: 'GET /me/accounts/{id}', call: (t) => h.get(`/me/accounts/${unitAcct}`, t, Q()) as Body, allowed: 200 },
    { name: 'GET /me/invoices/{id}', call: (t) => h.get(`/me/invoices/${unitInv}`, t, Q()) as Body, allowed: 200 },
    {
      name: 'GET /me/invoices/{id}/pdf',
      call: (t) => h.get(`/me/invoices/${unitInv}/pdf`, t, Q()) as Body,
      allowed: 200,
    },
    {
      name: 'GET /me/accounts/{id}/statement',
      call: (t) => h.get(`/me/accounts/${unitAcct}/statement`, t, RANGE()) as Body,
      allowed: 200,
    },
    {
      name: 'POST /me/accounts/{id}/statement-exports',
      call: post(`/me/accounts/${unitAcct}/statement-exports`),
      allowed: 201,
    },
    {
      name: 'GET /me/accounts/{id}/statement-exports/{exportId}',
      call: (t) => h.get(`/me/accounts/${unitAcct}/statement-exports/${exportId}`, t, Q()) as Body,
      allowed: 200,
    },
  ];
}

describe('BR-ACC-02 matrix: unit account routes (exact status per caller)', () => {
  beforeAll(async () => {
    await renderInvoicePdf(unitInv);
    await renderInvoicePdf(otherInv);
  });

  for (const [who, getToken, expected] of [
    ['current occupant', () => current.token, 'allowed'],
    ['second active occupant (not primary)', () => second.token, 'allowed'],
    ['former occupant', () => former.token, 404],
    ['member of another unit', () => otherUnit.token, 404],
    ['occupant whose occupancy has not started', () => future.token, 404],
    ['consumer of another tenant', () => otherTenant, 404],
  ] as const) {
    it(`BR-ACC-02: ${who} gets ${expected === 'allowed' ? 'the documented success' : String(expected)} on every unit-account route, with ${expected === 'allowed' ? 'no' : 'exactly one'} denial row per refusal`, async () => {
      for (const cell of unitRoutes()) {
        const before = await deniedRows();
        const res = await cell.call(getToken());
        const want = expected === 'allowed' ? cell.allowed : expected;
        expect(res.status, `${who}: ${cell.name} -> ${JSON.stringify(res.body)}`).toBe(want);
        const added = (await deniedRows()) - before;
        expect(added, `${who}: ${cell.name} denial rows`).toBe(expected === 'allowed' ? 0 : 1);
        if (expected !== 'allowed') {
          // No existence leak: the body of a refusal is the generic not-found envelope, with no document data.
          expect(res.body.error.code, `${who}: ${cell.name}`).toBe('NOT_FOUND');
          expect(JSON.stringify(res.body)).not.toContain(unitInv);
        }
      }
    });
  }

  it("BR-ACC-02: another unit's documents are 404 for the current occupant on every route (account, invoice, pdf, statement, exports)", async () => {
    const post = (t: string) =>
      h.req('post', `/me/accounts/${otherAcct}/statement-exports?propertyId=${P.id}`, {
        token: t,
        body,
        headers: { 'Idempotency-Key': newKey(h) },
      });
    const before = await deniedRows();
    const results = [
      await h.get(`/me/accounts/${otherAcct}`, current.token, Q()),
      await h.get(`/me/invoices/${otherInv}`, current.token, Q()),
      await h.get(`/me/invoices/${otherInv}/pdf`, current.token, Q()),
      await h.get(`/me/accounts/${otherAcct}/statement`, current.token, RANGE()),
      await post(current.token),
      await h.get(`/me/accounts/${otherAcct}/statement-exports/${exportId}`, current.token, Q()),
    ];
    expect(results.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404]);
    expect((await deniedRows()) - before).toBe(6);
  });

  it('BR-ACC-02: an export id read through another account of the same property is 404 (cross-pairing account and export)', async () => {
    const before = await deniedRows();
    const res = await h.get(`/me/accounts/${memberAcct}/statement-exports/${exportId}`, current.token, Q());
    expect(res.status).toBe(404);
    expect((await deniedRows()) - before).toBe(1);
    const res2 = await h.get(`/me/accounts/${unitAcct}/statement-exports/${memberExportId}`, current.token, Q());
    expect(res2.status).toBe(404);
  });

  it('BIL-07 / BR-ACC-02: a refused caller gets 404, never 409, for a PDF that is not rendered yet (no existence signal)', async () => {
    const pending = (await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['M-1']!, [LINE])), 201))
      .id as string;
    expect((await h.get(`/me/invoices/${pending}/pdf`, current.token, Q())).status).toBe(409);
    expect((await h.get(`/me/invoices/${pending}/pdf`, former.token, Q())).status).toBe(404);
    expect((await h.get(`/me/invoices/${pending}/pdf`, otherUnit.token, Q())).status).toBe(404);
    expect((await h.get(`/me/invoices/${pending}/pdf`, otherTenant, Q())).status).toBe(404);
  });

  it('BR-ACC-02: no token is 401 on every /me route', async () => {
    for (const cell of unitRoutes()) {
      const res = await cell.call(null);
      expect(res.status, cell.name).toBe(401);
    }
  });
});

describe('BR-ACC-02 matrix: own member account (granted always, to its member only)', () => {
  it('BR-ACC-02: the member reads their own member account, invoice, pdf, statement and exports', async () => {
    await renderInvoicePdf(memberInv);
    const cells = [
      await h.get(`/me/accounts/${memberAcct}`, current.token, Q()),
      await h.get(`/me/invoices/${memberInv}`, current.token, Q()),
      await h.get(`/me/invoices/${memberInv}/pdf`, current.token, Q()),
      await h.get(`/me/accounts/${memberAcct}/statement`, current.token, RANGE()),
      await h.get(`/me/accounts/${memberAcct}/statement-exports/${memberExportId}`, current.token, Q()),
    ];
    expect(cells.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
  });

  for (const [who, getToken] of [
    ['second occupant of the same unit', () => second.token],
    ['former occupant', () => former.token],
    ['member of another unit', () => otherUnit.token],
    ['consumer of another tenant', () => otherTenant],
  ] as const) {
    it(`BR-ACC-02: ${who} gets 404 on every route of someone else's member account, one denial row each`, async () => {
      const t = getToken();
      const before = await deniedRows();
      const results = [
        await h.get(`/me/accounts/${memberAcct}`, t, Q()),
        await h.get(`/me/invoices/${memberInv}`, t, Q()),
        await h.get(`/me/invoices/${memberInv}/pdf`, t, Q()),
        await h.get(`/me/accounts/${memberAcct}/statement`, t, RANGE()),
        await h.req('post', `/me/accounts/${memberAcct}/statement-exports?propertyId=${P.id}`, {
          token: t,
          body,
          headers: { 'Idempotency-Key': newKey(h) },
        }),
        await h.get(`/me/accounts/${memberAcct}/statement-exports/${memberExportId}`, t, Q()),
      ];
      expect(results.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404]);
      expect((await deniedRows()) - before).toBe(6);
    });
  }
});

describe('BR-ACC-02 matrix: lists (GET /me/accounts, GET /me/invoices)', () => {
  const ids = (res: { body: Body }) => (res.body.items as Array<{ id: string }>).map((x) => x.id).sort();

  it('BR-ACC-02: the current occupant lists exactly their unit account and member account, and exactly the invoices of both', async () => {
    const accounts = await h.get('/me/accounts', current.token, Q());
    expect(accounts.status, JSON.stringify(accounts.body)).toBe(200);
    expect(ids(accounts)).toEqual([unitAcct, memberAcct].sort());
    const invoices = await h.get('/me/invoices', current.token, Q());
    expect(invoices.status).toBe(200);
    expect(ids(invoices)).toEqual(expect.arrayContaining([unitInv, memberInv]));
    expect(ids(invoices)).not.toContain(otherInv);
    for (const row of invoices.body.items as Array<{ accountId: string; propertyId: string }>) {
      expect([unitAcct, memberAcct]).toContain(row.accountId);
      expect(row.propertyId).toBe(P.id);
    }
  });

  it("BR-ACC-02: the second active occupant lists the unit account and its invoices, not the first occupant's member account", async () => {
    const accounts = await h.get('/me/accounts', second.token, Q());
    expect(accounts.status).toBe(200);
    expect(ids(accounts)).toContain(unitAcct);
    expect(ids(accounts)).not.toContain(memberAcct);
    const invoices = await h.get('/me/invoices', second.token, Q());
    expect(ids(invoices)).toContain(unitInv);
    expect(ids(invoices)).not.toContain(memberInv);
    expect(ids(invoices)).not.toContain(otherInv);
  });

  it("BR-ACC-02: the former occupant, the occupant of another unit and a not-yet-started occupant see none of the unit's documents in lists", async () => {
    for (const who of [former, future]) {
      const accounts = await h.get('/me/accounts', who.token, Q());
      expect(accounts.status).toBe(200);
      expect(ids(accounts)).not.toContain(unitAcct);
      const invoices = await h.get('/me/invoices', who.token, Q());
      expect(invoices.status).toBe(200);
      expect(ids(invoices)).not.toContain(unitInv);
      expect(ids(invoices)).not.toContain(memberInv);
    }
    const other = await h.get('/me/invoices', otherUnit.token, Q());
    expect(ids(other)).toContain(otherInv);
    expect(ids(other)).not.toContain(unitInv);
  });

  it("BR-ACC-02: another tenant's consumer naming this property gets 404 on both lists, one denial row each", async () => {
    const before = await deniedRows();
    const a1 = await h.get('/me/accounts', otherTenant, Q());
    const a2 = await h.get('/me/invoices', otherTenant, Q());
    expect([a1.status, a2.status]).toEqual([404, 404]);
    expect((await deniedRows()) - before).toBe(2);
  });

  it('BR-ACC-02 / ADR-0008: no /me list or read accepts a number filter or any unknown key (400 exactly)', async () => {
    for (const path of ['/me/accounts', '/me/invoices']) {
      for (const extra of [{ number: 'INV-1' }, { invoiceNumber: 'x' }, { receiptNumber: 'x' }]) {
        const res = await h.get(path, current.token, { ...Q(), ...extra });
        expect(res.status, `${path} ${JSON.stringify(extra)}`).toBe(400);
      }
    }
    expect((await h.get(`/me/invoices/${unitInv}`, current.token, { ...Q(), number: 'x' })).status).toBe(400);
  });

  it('BR-ACC-02: a malformed id is 400 and a well-formed unknown id is 404 on every by-id route', async () => {
    const unknown = h.ids.next();
    expect((await h.get('/me/accounts/INV-0001', current.token, Q())).status).toBe(400);
    expect((await h.get('/me/invoices/INV-0001', current.token, Q())).status).toBe(400);
    expect((await h.get('/me/invoices/INV-0001/pdf', current.token, Q())).status).toBe(400);
    expect((await h.get(`/me/accounts/${unknown}`, current.token, Q())).status).toBe(404);
    expect((await h.get(`/me/invoices/${unknown}`, current.token, Q())).status).toBe(404);
    expect((await h.get(`/me/invoices/${unknown}/pdf`, current.token, Q())).status).toBe(404);
    expect((await h.get(`/me/accounts/${unknown}/statement`, current.token, RANGE())).status).toBe(404);
    expect((await h.get(`/me/accounts/${unitAcct}/statement-exports/${unknown}`, current.token, Q())).status).toBe(404);
  });

  it('OQ-78: the consumer invoice view carries no contact details or bank data, and the number is display only', async () => {
    const res = await h.get(`/me/invoices/${unitInv}`, current.token, { ...Q(), include: 'lines' });
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/mobile|email|accountNumber|ifsc|taxRegistration|gstin|billTo|pdfKey|receivables\//i);
    expect(res.body.number).toEqual(expect.any(String));
  });

  it('BIL-13 / BR-ACC-02: the consumer statement equals the staff statement of the same account over the same range', async () => {
    const mine = await h.get(`/me/accounts/${unitAcct}/statement`, current.token, RANGE());
    const staffView = await h.get(`/properties/${P.id}/accounts/${unitAcct}/statement`, staff, {
      from: '2026-01-01',
      to: '2026-12-31',
    });
    expect(mine.status).toBe(200);
    expect(mine.body).toEqual(staffView.body);
  });
});

describe('BR-ACC-02 staff routes refuse the consumer and the other way round', () => {
  it('BR-ACC-02: a consumer is refused (403) on the staff document routes of their own unit account', async () => {
    const res = await Promise.all([
      h.get(`/properties/${P.id}/accounts/${unitAcct}`, current.token),
      h.get(`/properties/${P.id}/accounts/${unitAcct}/statement`, current.token, {
        from: '2026-01-01',
        to: '2026-12-31',
      }),
      h.get(`/properties/${P.id}/invoices/${unitInv}/pdf`, current.token),
      h.get(`/properties/${P.id}/accounts/${unitAcct}/statement-exports/${exportId}`, current.token),
    ]);
    // A consumer holds invoice:read only with the own scope; the staff routes need it unrestricted.
    expect(res.map((r) => r.status)).toEqual([403, 403, 403, 403]);
  });
});

describe('BR-ACC-02 which property a /me request means', () => {
  it('BR-ACC-02: without a propertyId the active property of the token is used; with a property the consumer has no grant in, the answer is 404', async () => {
    const implicit = await h.get('/me/accounts', current.token);
    expect(implicit.status, JSON.stringify(implicit.body)).toBe(200);
    expect((implicit.body.items as Array<{ id: string }>).map((x) => x.id)).toContain(unitAcct);
    const otherProperty = await h.get('/me/accounts', current.token, { propertyId: a.p2 });
    expect(otherProperty.status).toBe(404);
    const unknown = await h.get('/me/invoices', current.token, { propertyId: h.ids.next() });
    expect(unknown.status).toBe(404);
  });

  it("BR-ACC-02: a staff administrator holds no own-scope grant: /me document routes by id are 404 (never the unit's documents)", async () => {
    const q = { propertyId: P.id };
    const results = [
      await h.get(`/me/accounts/${unitAcct}`, staff, q),
      await h.get(`/me/invoices/${unitInv}`, staff, q),
      await h.get(`/me/invoices/${unitInv}/pdf`, staff, q),
      await h.get(`/me/accounts/${unitAcct}/statement`, staff, { ...q, from: '2026-01-01', to: '2026-12-31' }),
    ];
    expect(results.map((r) => r.status)).toEqual([404, 404, 404, 404]);
    const lists = [await h.get('/me/accounts', staff, q), await h.get('/me/invoices', staff, q)];
    for (const l of lists) {
      expect(l.status).toBe(200);
      expect(l.body.items).toEqual([]);
    }
  });
});
