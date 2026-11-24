import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { csvPost, expectStatus } from './support/registry';
import { LINE, makeProperty, newKey, postInvoice, unitBody, type PropertyFixture } from './support/receivables-s2';
import { accountOf } from './support/receivables-s3';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld } from './support/world';

/**
 * I4 slice 7 fix 2, m12 (BIL-13, ADR-0007): a consumer's statement export for the same account and period, requested again
 * while the first is still requested, returns that first export (no second row, no second event). Another occupant asking for
 * the same period is a different request and gets their own export.
 */
let h: Harness;
let a: TenantWorld;
let staff: string;
let P: PropertyFixture;
let acct: string;
let first: string;
let second: string;
const HEADER = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
const RANGE = { from: '2026-04-01', to: '2026-06-30' };

async function consumerFor(mobile: string, primary: boolean): Promise<string> {
  const row = `Dedupe ${mobile.slice(-4)},${mobile},,en,,D-1,owner,2026-01-01,,${primary ? 'yes' : 'no'}`;
  await expectStatus(
    await csvPost(h, `/properties/${P.id}/members/import?invite=true`, staff, [HEADER, row].join('\r\n') + '\r\n'),
    200,
  );
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: `Dedupe ${mobile.slice(-4)}` });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P.id });
}

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  staff = await freshToken(h, a.admin);
  P = await makeProperty(h, staff, 'QA S7 Dedupe', { unitCodes: ['D-1'] });
  await expectStatus(await postInvoice(h, staff, P.id, unitBody(P.units['D-1']!, [LINE])), 201);
  acct = (await accountOf(h, P.id, P.units['D-1']!))!.id;
  first = await consumerFor('+919800007301', true);
  second = await consumerFor('+919800007302', false);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const post = (token: string) =>
  h.req('post', `/me/accounts/${acct}/statement-exports?propertyId=${P.id}`, {
    token,
    body: RANGE,
    headers: { 'Idempotency-Key': newKey(h) },
  });

describe('m12 BIL-13 a consumer statement export is deduplicated while it is requested', () => {
  it('m12: the same occupant asking again for the same period, with another key, gets the first export back', async () => {
    const one = await expectStatus(await post(first), 201);
    const two = await post(first);
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    expect(two.body.id).toBe(one.id);
  });

  it('m12: another occupant asking for the same period gets their own export', async () => {
    const one = await expectStatus(await post(first), 200);
    const theirs = await expectStatus(await post(second), 201);
    expect(theirs.id).not.toBe(one.id);
  });
});
