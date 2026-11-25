import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import { LINE, makeProperty, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 7 fix O2 (OQ-94): a /me document is visible only to a member in state `active`. A suspended or invited member
 * gets 404 with one denial row per refused request, exactly as a former occupant does. Staff are unchanged (checked below).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let staff: string;
let P: PropertyFixture;
let token: string;
let memberId: string;
let unitAcct: string;
let memberAcct: string;
let unitInv: string;
let memberInv: string;
const MOBILE = '+919800007201';
const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';

const deniedRows = async () =>
  Number(
    (await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied'`))[0]!
      .n,
  );

const setMemberState = (state: 'active' | 'suspended' | 'invited') =>
  h.db.superPool.query(`UPDATE residency.member SET status = $2 WHERE id = $1`, [memberId, state]);

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  staff = await freshToken(h, a.admin);
  P = await makeProperty(h, staff, 'QA I4S7 O2', { unitCodes: ['O-1'] });
  unitInv = (await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['O-1']!, [LINE])), 201))
    .id as string;
  unitAcct = (await accountOf(h, P.id, P.units['O-1']!))!.id;
  const row = `Resident O2,${MOBILE},,en,,O-1,owner,2026-01-01,,yes`;
  expect(
    (await csvPost(h, `/properties/${P.id}/members/import?invite=true`, staff, [HEADER, row].join('\r\n') + '\r\n'))
      .status,
  ).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, MOBILE, { displayName: 'Resident O2' });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  token = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id });
  const m = await h.db.superPool.query<{ id: string }>(
    `SELECT id FROM residency.member WHERE property_id = $1 AND user_id = $2`,
    [P.id, accepted.body.userId],
  );
  memberId = m.rows[0]!.id;
  memberInv = (await expectStatus(await postInvoice(h, staff, P.id, { target: { memberId }, lines: [LINE] }), 201))
    .id as string;
  memberAcct = (await h.get(`/properties/${P.id}/invoices/${memberInv}`, staff)).body.accountId as string;
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('OQ-94 / BR-ACC-02: a /me document is visible only to an active member', () => {
  it('O2: an active member reads the unit account, its invoice and their own member account', async () => {
    await setMemberState('active');
    expect((await h.get(`/me/accounts/${unitAcct}`, token, { propertyId: P.id })).status).toBe(200);
    expect((await h.get(`/me/accounts/${memberAcct}`, token, { propertyId: P.id })).status).toBe(200);
  });

  for (const state of ['suspended', 'invited'] as const) {
    it(`O2: a ${state} member gets 404 on every /me document read, one denial row per refusal`, async () => {
      await setMemberState(state);
      try {
        const before = await deniedRows();
        const reads = [
          h.get(`/me/accounts/${unitAcct}`, token, { propertyId: P.id }),
          h.get(`/me/accounts/${memberAcct}`, token, { propertyId: P.id }),
          h.get(`/me/invoices/${unitInv}`, token, { propertyId: P.id }),
          h.get(`/me/invoices/${memberInv}`, token, { propertyId: P.id }),
        ];
        for (const r of reads) expect((await r).status).toBe(404);
        expect((await deniedRows()) - before).toBe(reads.length);
      } finally {
        await setMemberState('active');
      }
    });
  }

  it('O2: staff reads of the same documents are unchanged while the member is suspended', async () => {
    await setMemberState('suspended');
    try {
      expect((await h.get(`/properties/${P.id}/invoices/${unitInv}`, staff)).status).toBe(200);
      expect((await h.get(`/properties/${P.id}/accounts/${unitAcct}`, staff)).status).toBe(200);
    } finally {
      await setMemberState('active');
    }
  });

  it('O2: the consumer lists show no documents while suspended', async () => {
    await setMemberState('suspended');
    try {
      const accounts = await h.get(`/me/accounts`, token, { propertyId: P.id });
      expect(accounts.status).toBe(200);
      expect(accounts.body.items ?? accounts.body.data ?? []).toEqual([]);
    } finally {
      await setMemberState('active');
    }
  });
});
