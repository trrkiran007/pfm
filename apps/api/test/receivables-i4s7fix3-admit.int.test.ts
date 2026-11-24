import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import { LINE, makeProperty, newKey, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld } from './support/world';

/**
 * I4 slice 7 fix pass 3, m6 (fix 2 O2 / BR-ACC-02): the account admit check runs before the idempotent replay, and `enter`
 * runs once per request. A former occupant who replays a key they used while they were an occupant gets the same 404 as any
 * other request of theirs, with one denial row, and never the first export again.
 */
let h: Harness;
let a: TenantWorld;
let staff: string;
let P: PropertyFixture;
let acct: string;
let owner: { token: string; memberId: string };
let former: { token: string; memberId: string };
const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
const RANGE = { from: '2026-04-01', to: '2026-06-30' };

async function consumerFor(
  mobile: string,
  units: readonly string[],
  primary: boolean,
): Promise<{ token: string; memberId: string }> {
  const rows = units.map(
    (unit) => `Resident ${mobile.slice(-4)},${mobile},,en,,${unit},owner,2026-01-01,,${primary ? 'yes' : 'no'}`,
  );
  expect(
    (await csvPost(h, `/properties/${P.id}/members/import?invite=true`, staff, [HEADER, ...rows].join('\r\n') + '\r\n'))
      .status,
  ).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: `Resident ${mobile.slice(-4)}` });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  const token = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id });
  const member = await sql<{ id: string }>(
    h,
    `SELECT id FROM residency.member WHERE property_id = $1 AND user_id = $2`,
    [P.id, accepted.body.userId as string],
  );
  return { token, memberId: member[0]!.id };
}

const requestAs = (token: string, key: string) =>
  h.req('post', `/me/accounts/${acct}/statement-exports?propertyId=${P.id}`, {
    token,
    body: RANGE,
    headers: { 'Idempotency-Key': key },
  });

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  staff = await freshToken(h, a.admin);
  P = await makeProperty(h, staff, 'M6 Admit', { unitCodes: ['A-1', 'A-2'] });
  await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['A-1']!, [LINE])), 201);
  acct = (await accountOf(h, P.id, P.units['A-1']!))!.id;
  owner = await consumerFor('+919800007401', ['A-1'], true);
  // The former occupant of A-1 still occupies A-2, so the outer check passes and only the account admit refuses A-1.
  former = await consumerFor('+919800007402', ['A-1', 'A-2'], false);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

describe('m6 (fix 3, BR-ACC-02, ADR-0007): the admit check comes before the idempotent replay', () => {
  it('m6: a former occupant who replays an answered key gets 404 with one denial row, not the first export', async () => {
    const key = newKey(h);
    const made = await requestAs(former.token, key);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    // The occupancy of A-1 ends; the occupancy of A-2 stays, so the caller is still a consumer of the property.
    const occ = await sql<{ id: string; version: number }>(
      h,
      `SELECT id, version FROM residency.occupancy WHERE member_id = $1 AND unit_id = $2`,
      [former.memberId, P.units['A-1']!],
    );
    expect(occ).toHaveLength(1);
    await expectStatus(
      await h.post(`/properties/${P.id}/occupancies/${occ[0]!.id}/end`, staff, {
        endDate: '2026-03-31',
        version: occ[0]!.version,
      }),
      200,
    );
    const before = Number((await denialRows(h, acct))[0]!.n);
    const replay = await requestAs(former.token, key);
    expect([replay.status, replay.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    expect(JSON.stringify(replay.body)).not.toContain(made.body.id);
    expect(Number((await denialRows(h, acct))[0]!.n) - before).toBe(1);
  });

  it('m6: an occupant who replays an answered key still gets the first answer', async () => {
    const key = newKey(h);
    const made = await requestAs(owner.token, key);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const replay = await requestAs(owner.token, key);
    expect([replay.status, replay.body.id]).toEqual([201, made.body.id]);
  });
});
