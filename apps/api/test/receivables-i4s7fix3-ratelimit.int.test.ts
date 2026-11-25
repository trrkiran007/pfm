import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import { LINE, makeProperty, newKey, postInvoice, sql, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld } from './support/world';

/**
 * I4 slice 7 fix pass 3, C2 (coordinator ruling): a consumer's statement export requests are rate limited per member per
 * hour. The default is 20, stored on the property's billing row (migration 0042) and read in the request's transaction;
 * the count is of exports the member created in the last hour, so a replayed key is not charged. Staff are not limited.
 */
let h: Harness;
let a: TenantWorld;
let staff: string;
let P: PropertyFixture;
let acct: string;
let first: { token: string };
let second: { token: string };
const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
const RANGE = { from: '2026-04-01', to: '2026-06-30' };

async function consumerFor(mobile: string, unit: string, primary: boolean): Promise<{ token: string }> {
  const row = `Resident ${mobile.slice(-4)},${mobile},,en,,${unit},owner,2026-01-01,,${primary ? 'yes' : 'no'}`;
  expect(
    (await csvPost(h, `/properties/${P.id}/members/import?invite=true`, staff, [HEADER, row].join('\r\n') + '\r\n'))
      .status,
  ).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: `Resident ${mobile.slice(-4)}` });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return { token: await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id }) };
}

const requestAsMember = (token: string, key: string) =>
  h.req('post', `/me/accounts/${acct}/statement-exports?propertyId=${P.id}`, {
    token,
    body: RANGE,
    headers: { 'Idempotency-Key': key },
  });

const exportCount = async (): Promise<number> =>
  Number(
    (
      await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM receivables.statement_export WHERE account_id = $1`,
        [acct],
      )
    )[0]!.n,
  );

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  staff = await freshToken(h, a.admin);
  P = await makeProperty(h, staff, 'C2 Rate Limit', { unitCodes: ['R-1'] });
  await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['R-1']!, [LINE])), 201);
  acct = (await accountOf(h, P.id, P.units['R-1']!))!.id;
  first = await consumerFor('+919800007301', 'R-1', true);
  second = await consumerFor('+919800007302', 'R-1', false);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

describe('BIL-13 / ADR-0007 C2: a consumer statement export request is limited per member per hour', () => {
  it('BIL-13: the default is 20 per hour, stored on the property billing row (column default read back from PostgreSQL)', async () => {
    const rows = await sql<{ def: string | null }>(
      h,
      `SELECT column_default AS def FROM information_schema.columns
        WHERE table_schema = 'receivables' AND table_name = 'property_billing'
          AND column_name = 'statement_exports_per_member_hour'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.def).toMatch(/^20\b/);
  });

  it('BIL-13: the 21st consumer request in an hour is 429 RATE_LIMITED and writes nothing; the first 20 are 201', async () => {
    for (let i = 0; i < 20; i += 1) {
      const res = await requestAsMember(first.token, newKey(h));
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
    const before = await exportCount();
    const refused = await requestAsMember(first.token, newKey(h));
    expect([refused.status, refused.body.error.code]).toEqual([429, 'RATE_LIMITED']);
    expect(await exportCount()).toBe(before);
  });

  it('BIL-13: the limit is per member: the other occupant of the unit is not refused', async () => {
    const res = await requestAsMember(second.token, newKey(h));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('BIL-13: the stored per-property setting governs the limit: a lowered value refuses the next request', async () => {
    const updated = await sql<{ id: string }>(
      h,
      `UPDATE receivables.property_billing SET statement_exports_per_member_hour = 2 WHERE property_id = $1 RETURNING id`,
      [P.id],
    );
    expect(updated).toHaveLength(1);
    // second has one export in the last hour; with a limit of 2 one more is allowed and the next is refused.
    const key = newKey(h);
    const made = await requestAsMember(second.token, key);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const refused = await requestAsMember(second.token, newKey(h));
    expect([refused.status, refused.body.error.code]).toEqual([429, 'RATE_LIMITED']);
    // A replay of an answered key is not charged: it returns the first export even at the limit.
    const replay = await requestAsMember(second.token, key);
    expect([replay.status, replay.body.id]).toEqual([201, made.body.id]);
  });

  it('BIL-13: staff statement exports are not limited (25 in a row are 201)', async () => {
    for (let i = 0; i < 25; i += 1) {
      const res = await h.req('post', `/properties/${P.id}/accounts/${acct}/statement-exports`, {
        token: staff,
        body: RANGE,
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
  });
});
