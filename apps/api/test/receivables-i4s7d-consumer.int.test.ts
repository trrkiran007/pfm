import { invoicePdfKey } from '@propsquare/application-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import { LINE, makeProperty, newKey, postInvoice, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 7 part 4, consumer reads (BR-ACC-02, OQ-78, ADR-0008): /me/accounts, /me/invoices and their PDF and statement.
 * The matrix: a current occupant sees the unit's documents (earlier ones too), a former occupant and a member of another
 * unit get 404, the consumer's own member account is always visible, another tenant gets 404. Every denial is one row.
 * No `number` filter exists under /me.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let token: string;
let P: PropertyFixture;
let earlierInvoiceId: string;
let unitAccountId: string;
let otherUnitAccountId: string;
let current: { token: string; memberId: string };
let former: { token: string; memberId: string };
let otherUnit: { token: string; memberId: string };
let otherTenantConsumerToken: string;
const MOBILE = { current: '+919800000911', former: '+919800000912', other: '+919800000913' };

async function memberIdOf(propertyId: string, userId: string): Promise<string> {
  const r = await h.db.superPool.query<{ id: string }>(
    `SELECT id FROM residency.member WHERE property_id = $1 AND user_id = $2`,
    [propertyId, userId],
  );
  return r.rows[0]!.id;
}

async function consumerFor(mobile: string, csvRow: string): Promise<{ token: string; memberId: string }> {
  expect((await csvPost(h, `/properties/${P.id}/members/import?invite=true`, token, csvRow)).status).toBe(200);
  // The drain sends every pending invitation; the accept below checks that this member's one was sent.
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: `Resident ${mobile.slice(-3)}` });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  const tok = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id });
  return { token: tok, memberId: await memberIdOf(P.id, accepted.body.userId as string) };
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  token = await freshToken(h, a.admin);
  P = await makeProperty(h, token, 'Consumer Docs', { unitCodes: ['C-1', 'C-2'] });
  // An invoice on C-1 posted before anyone lives there: an occupant who moves in later still sees it.
  earlierInvoiceId = (await expectStatus(await postInvoice(h, token, P.id, unitBody(P.units['C-1']!, [LINE])), 201))
    .id as string;
  unitAccountId = (await accountOf(h, P.id, P.units['C-1']!))!.id;
  await expectStatus(await postInvoice(h, token, P.id, unitBody(P.units['C-2']!, [LINE])), 201);
  otherUnitAccountId = (await accountOf(h, P.id, P.units['C-2']!))!.id;

  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  current = await consumerFor(
    MOBILE.current,
    [header, `Current Resident,${MOBILE.current},,en,,C-1,owner,2026-01-01,,yes`].join('\r\n') + '\r\n',
  );
  former = await consumerFor(
    MOBILE.former,
    [header, `Former Resident,${MOBILE.former},,en,,C-1,owner,2026-01-01,,no`].join('\r\n') + '\r\n',
  );
  // The former occupant moved out (MEM-06): the occupancy ended before today, so no unit fact is active any more.
  const occupancy = await h.db.superPool.query<{ id: string; version: number }>(
    `SELECT id, version FROM residency.occupancy WHERE member_id = $1`,
    [former.memberId],
  );
  await expectStatus(
    await h.post(`/properties/${P.id}/occupancies/${occupancy.rows[0]!.id}/end`, token, {
      endDate: '2026-06-30',
      version: occupancy.rows[0]!.version,
    }),
    200,
  );
  otherUnit = await consumerFor(
    MOBILE.other,
    [header, `Other Unit Resident,${MOBILE.other},,en,,C-2,owner,2026-01-01,,yes`].join('\r\n') + '\r\n',
  );
  const otherTenantUser = await freshToken(h, b.consumer);
  otherTenantConsumerToken = otherTenantUser;
}, 600_000);

afterAll(async () => {
  await h?.close();
});

describe('BR-ACC-02 consumer accounts (GET /me/accounts, GET /me/accounts/{id})', () => {
  it('BR-ACC-02: a current occupant sees the unit account and no other unit account', async () => {
    const res = await h.get('/me/accounts', current.token, { propertyId: P.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = (res.body.items as Array<{ id: string }>).map((x) => x.id);
    expect(ids).toContain(unitAccountId);
    expect(ids).not.toContain(otherUnitAccountId);
  });

  it('BR-ACC-02: a former occupant sees no account of the unit', async () => {
    const res = await h.get('/me/accounts', former.token, { propertyId: P.id });
    expect(res.status).toBe(200);
    expect((res.body.items as Array<{ id: string }>).map((x) => x.id)).not.toContain(unitAccountId);
  });

  it('BR-ACC-02: the current occupant reads the unit account; the former occupant and the other unit get 404 with one denial row each', async () => {
    expect((await h.get(`/me/accounts/${unitAccountId}`, current.token, { propertyId: P.id })).status).toBe(200);
    const before = Number((await denialRows(h, unitAccountId))[0]!.n);
    expect((await h.get(`/me/accounts/${unitAccountId}`, former.token, { propertyId: P.id })).status).toBe(404);
    expect((await h.get(`/me/accounts/${unitAccountId}`, otherUnit.token, { propertyId: P.id })).status).toBe(404);
    expect(Number((await denialRows(h, unitAccountId))[0]!.n) - before).toBe(2);
  });

  it('BR-ACC-02: another tenant consumer gets 404 for the account, with one denial row', async () => {
    const before = Number((await denialRows(h, unitAccountId))[0]!.n);
    const res = await h.get(`/me/accounts/${unitAccountId}`, otherTenantConsumerToken, { propertyId: P.id });
    expect(res.status).toBe(404);
    expect(Number((await denialRows(h, unitAccountId))[0]!.n) - before).toBe(1);
  });

  it('BR-ACC-02: the consumer sees their own member account, which no unit grants', async () => {
    const memberInvoice = await expectStatus(
      await postInvoice(h, token, P.id, { target: { memberId: current.memberId }, lines: [LINE] }),
      201,
    );
    const memberAccount = (await h.get(`/properties/${P.id}/invoices/${memberInvoice.id as string}`, token)).body
      .accountId as string;
    expect((await h.get(`/me/accounts/${memberAccount}`, current.token, { propertyId: P.id })).status).toBe(200);
    expect((await h.get(`/me/accounts/${memberAccount}`, otherUnit.token, { propertyId: P.id })).status).toBe(404);
  });

  it('BR-ACC-02 validation: a malformed account id is 400', async () => {
    expect((await h.get('/me/accounts/not-a-uuid', current.token, { propertyId: P.id })).status).toBe(400);
  });
});

describe('BR-ACC-02 consumer invoices and documents (/me/invoices)', () => {
  it('BR-ACC-02 / OQ-78: the current occupant lists the unit invoices, the earlier one included, and no number filter exists', async () => {
    const res = await h.get('/me/invoices', current.token, { propertyId: P.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = (res.body.items as Array<{ id: string }>).map((x) => x.id);
    expect(ids).toContain(earlierInvoiceId);
    const withNumber = await h.get('/me/invoices', current.token, { propertyId: P.id, number: 'INV-1' });
    expect(withNumber.status).toBe(400);
  });

  it('BR-ACC-02: the current occupant reads the invoice by id; a former occupant gets 404 and one denial row', async () => {
    expect((await h.get(`/me/invoices/${earlierInvoiceId}`, current.token, { propertyId: P.id })).status).toBe(200);
    const before = Number((await denialRows(h, earlierInvoiceId))[0]!.n);
    expect((await h.get(`/me/invoices/${earlierInvoiceId}`, former.token, { propertyId: P.id })).status).toBe(404);
    expect(Number((await denialRows(h, earlierInvoiceId))[0]!.n) - before).toBe(1);
  });

  it('BIL-07 / API-07: the PDF link of an invoice is 409 until rendered, then a signed link for the occupant only', async () => {
    const pending = await h.get(`/me/invoices/${earlierInvoiceId}/pdf`, current.token, { propertyId: P.id });
    expect(pending.status).toBe(409);
    const key = invoicePdfKey(a.tenantId, P.id, earlierInvoiceId);
    await h.db.superPool.query('UPDATE receivables.invoice SET pdf_key = $2 WHERE id = $1', [earlierInvoiceId, key]);
    const ok = await h.get(`/me/invoices/${earlierInvoiceId}/pdf`, current.token, { propertyId: P.id });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.url).toContain(key);
    expect((await h.get(`/me/invoices/${earlierInvoiceId}/pdf`, former.token, { propertyId: P.id })).status).toBe(404);
  });

  it('BIL-13: the current occupant reads the statement of the unit account; the former occupant gets 404', async () => {
    const q = { propertyId: P.id, from: '2026-01-01', to: '2026-12-31' };
    const res = await h.get(`/me/accounts/${unitAccountId}/statement`, current.token, q);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.accountId).toBe(unitAccountId);
    expect((await h.get(`/me/accounts/${unitAccountId}/statement`, former.token, q)).status).toBe(404);
  });

  it('BIL-13 / ADR-0007: the current occupant requests a statement export under Idempotency-Key; the former occupant gets 404', async () => {
    const body = { from: '2026-01-01', to: '2026-12-31' };
    const key = newKey(h);
    const res = await h.req('post', `/me/accounts/${unitAccountId}/statement-exports?propertyId=${P.id}`, {
      token: current.token,
      body,
      headers: { 'Idempotency-Key': key },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ accountId: unitAccountId, state: 'requested', url: null });
    const got = await h.get(`/me/accounts/${unitAccountId}/statement-exports/${res.body.id as string}`, current.token, {
      propertyId: P.id,
    });
    expect(got.status).toBe(200);
    const denied = await h.req('post', `/me/accounts/${unitAccountId}/statement-exports?propertyId=${P.id}`, {
      token: former.token,
      body,
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(denied.status).toBe(404);
  });
});
