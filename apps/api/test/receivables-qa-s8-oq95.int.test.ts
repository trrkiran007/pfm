import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, type TenantWorld, type World } from './support/world';
import { expectLedgerAndNumbering } from './support/receivables-s2';
import { drainRunPosts } from './support/e2e-worker';

/**
 * I4 slice 8 contract probes for OQ-95 (owner ruling 2026-11-25) with OQ-88 and BIL-03/BIL-05: which members of a recurring
 * run become items. Written from the ruling text, through the public API (run preview) and read back from the database.
 *
 *   - a member with neither an individual assignment nor a property default for members: no item, no exception;
 *   - a member with an individual assignment is billed whether or not a default exists;
 *   - the members default bills non-occupant members and skips occupants of billed units (MEMBER_IS_OCCUPANT);
 *   - a unit with no plan stays a NO_FEE_PLAN exception.
 */
let h: Harness;
let w: World;
let a: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

let serial = 0;
async function head(p: string): Promise<string> {
  const res = await h.post(`/properties/${p}/charge-heads`, a.admin.accessToken, {
    name: `S8 head ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 1 + (++serial % 900),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function plan(p: string, headId: string, amountMinor = 100000): Promise<string> {
  const res = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
    name: `S8 plan ${h.ids.next().slice(-8)}`,
    cycle: 'monthly',
    lines: [{ kind: 'fixed', chargeHeadId: headId, amountMinor }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function assignTo(p: string, feePlanId: string, targetType: string, targetId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
    feePlanId,
    targetType,
    targetId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
async function memberOf(p: string, name: string): Promise<string> {
  const id = h.ids.next();
  await sql(
    h,
    `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
    [id, a.tenantId, p, name, `${id}@example.test`],
  );
  return id;
}
async function occupy(p: string, unitId: string, memberId: string): Promise<void> {
  const res = await h.post(`/properties/${p}/units/${unitId}/occupancies`, a.admin.accessToken, {
    memberId,
    type: 'owner',
    startDate: '2026-01-01',
    isPrimary: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
const runsPath = (p: string) => `/properties/${p}/invoice-runs`;
const preview = (p: string) =>
  h.req('post', runsPath(p), {
    token: a.admin.accessToken,
    body: { kind: 'recurring', period: todayIst(h) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const itemsOf = (runId: string) =>
  sql<{ subject_kind: string; subject_id: string; state: string; code: string | null }>(
    h,
    `SELECT subject_kind, subject_id::text AS subject_id, state, code FROM receivables.invoice_run_item WHERE run_id = $1`,
    [runId],
  );

/** A property with `codes` vacant units; the first `planned` of them on a unit plan. */
async function property(planned: number, total: number): Promise<{ fx: PropertyFixture; codes: string[] }> {
  const codes = Array.from({ length: total }, (_, i) => `S-${String(i + 1).padStart(3, '0')}`);
  const fx = await makeProperty(h, a.admin.accessToken, `S8 ${h.ids.next().slice(-6)}`, { unitCodes: codes });
  const unitPlan = await plan(fx.id, await head(fx.id));
  for (const c of codes.slice(0, planned)) await assignTo(fx.id, unitPlan, 'unit', fx.units[c]!);
  return { fx, codes };
}

describe('OQ-95 BIL-05 a member with no applicable plan is not a run subject', () => {
  it('OQ-95: with no members plan, plain members (occupant or not) give no item and no exception; the unplanned unit stays NO_FEE_PLAN', async () => {
    const { fx } = await property(1, 2); // S-001 planned, S-002 has no plan
    const occupant = await memberOf(fx.id, 'S8 Occupant');
    const stranger = await memberOf(fx.id, 'S8 Stranger');
    await occupy(fx.id, fx.units['S-001']!, occupant);

    const run = await preview(fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const items = await itemsOf(run.body.id);
    expect(
      items.filter((i) => i.subject_kind === 'member'),
      'no member item of any state',
    ).toEqual([]);
    expect(items.some((i) => i.subject_id === stranger || i.subject_id === occupant)).toBe(false);
    const unplanned = items.find((i) => i.subject_id === fx.units['S-002']!);
    expect(unplanned).toMatchObject({ state: 'exception', code: 'NO_FEE_PLAN' });
    expect(items.find((i) => i.subject_id === fx.units['S-001']!)).toMatchObject({ state: 'ready', code: null });
    expect(run.body.counts).toMatchObject({ items: 2, ready: 1, skipped: 0, exception: 1 });
  });

  it('OQ-95: a member with an individual assignment is still billed when there is no members default, and the post bills exactly that member', async () => {
    const { fx } = await property(1, 1);
    const own = await plan(fx.id, await head(fx.id), 250000);
    const individual = await memberOf(fx.id, 'S8 Individual');
    const plain = await memberOf(fx.id, 'S8 Plain');
    await assignTo(fx.id, own, 'member', individual);

    const run = await preview(fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const items = await itemsOf(run.body.id);
    expect(items.find((i) => i.subject_id === individual)).toMatchObject({ state: 'ready', code: null });
    expect(items.some((i) => i.subject_id === plain)).toBe(false);
    expect(run.body.counts).toMatchObject({ items: 2, ready: 2, exception: 0, skipped: 0 });

    const posted = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/post`, {
      token: a.admin.accessToken,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
    await drainRunPosts(h, fx.id);
    const billed = await sql<{ member_id: string | null; unit_id: string | null }>(
      h,
      `SELECT ba.member_id::text AS member_id, ba.unit_id::text AS unit_id
         FROM receivables.invoice i JOIN receivables.billable_account ba ON ba.id = i.account_id WHERE i.run_id = $1`,
      [run.body.id],
    );
    expect(billed.filter((b) => b.member_id === individual)).toHaveLength(1);
    expect(billed.some((b) => b.member_id === plain)).toBe(false);
    expect(billed).toHaveLength(2);
    await expectLedgerAndNumbering(h, [fx.id], 'OQ-95 individual');
  });

  it('OQ-95 / OQ-88: with a members default, non-occupants are billed, occupants of billed units are MEMBER_IS_OCCUPANT, an occupant with an individual plan is billed, a unitless plan gap stays NO_FEE_PLAN', async () => {
    const { fx } = await property(2, 3); // S-001 and S-002 planned, S-003 has no plan
    const headId = await head(fx.id);
    const dflt = await plan(fx.id, headId);
    const own = await plan(fx.id, headId);
    const occupant = await memberOf(fx.id, 'S8 D Occupant');
    const individualOcc = await memberOf(fx.id, 'S8 D Individual Occupant');
    const stranger = await memberOf(fx.id, 'S8 D Stranger');
    const occOfUnplanned = await memberOf(fx.id, 'S8 D Occupant Of Unplanned');
    await occupy(fx.id, fx.units['S-001']!, occupant);
    await occupy(fx.id, fx.units['S-002']!, individualOcc);
    await occupy(fx.id, fx.units['S-003']!, occOfUnplanned);
    await assignTo(fx.id, dflt, 'property_members', fx.id);
    await assignTo(fx.id, own, 'member', individualOcc);

    const run = await preview(fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const items = await itemsOf(run.body.id);
    const of = (s: string) => items.find((i) => i.subject_id === s);
    expect(of(occupant)).toMatchObject({ state: 'skipped', code: 'MEMBER_IS_OCCUPANT' });
    expect(of(stranger)).toMatchObject({ state: 'ready', code: null });
    expect(of(individualOcc)).toMatchObject({ state: 'ready', code: null });
    // The unit S-003 is an exception (no plan) so it is not billed in the run: its occupant is billed on the member account.
    expect(of(fx.units['S-003']!)).toMatchObject({ state: 'exception', code: 'NO_FEE_PLAN' });
    expect(
      of(occOfUnplanned),
      'occupant of a unit that is not billed in this run is billed under the default',
    ).toMatchObject({
      state: 'ready',
      code: null,
    });
    expect(run.body.counts).toMatchObject({ items: 7, ready: 5, skipped: 1, exception: 1 });
  });
});
