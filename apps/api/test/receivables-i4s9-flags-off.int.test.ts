import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, type TenantWorld, type World } from './support/world';
import { drainRunPosts } from './support/e2e-worker';

/**
 * I4 slice 9 (BIL-14, PRK-09, Q-12): with both P1 billing settings off, a recurring run gives exactly the output it gave
 * before slice 9. The expectation below is stored here, computed by hand from the plan definition (not from the server):
 *
 *   plan: fixed 50,000 paise + 300 paise per sq ft on an 18% head; unit area 1,000 sq ft
 *   => subtotal 350,000 paise, tax 63,000 paise, total 413,000 paise per unit.
 *
 * Units G-001 to G-003 carry the plan and are billed in full (vacant units included, skip off). G-004 has no plan.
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
    name: `S9 flags-off head ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 1 + (++serial % 900),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function plan(p: string, headId: string): Promise<string> {
  const res = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
    name: `S9 flags-off plan ${h.ids.next().slice(-8)}`,
    cycle: 'monthly',
    lines: [
      { kind: 'fixed', chargeHeadId: headId, amountMinor: 50000 },
      { kind: 'per_area', chargeHeadId: headId, ratePerUnitMinor: 300, rateUom: 'sqft' },
    ],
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
const runsPath = (p: string) => `/properties/${p}/invoice-runs`;
const preview = (p: string) =>
  h.req('post', runsPath(p), {
    token: a.admin.accessToken,
    body: { kind: 'recurring', period: todayIst(h) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const itemsOf = (runId: string) =>
  sql<{ subject_kind: string; subject_id: string; state: string; code: string | null; total: string }>(
    h,
    `SELECT subject_kind, subject_id::text AS subject_id, state, code, total_minor::text AS total
       FROM receivables.invoice_run_item WHERE run_id = $1 ORDER BY position`,
    [runId],
  );

async function property(): Promise<{ fx: PropertyFixture; unitPlan: string }> {
  const fx = await makeProperty(h, a.admin.accessToken, `S9 off ${h.ids.next().slice(-6)}`, {
    unitCodes: ['G-001', 'G-002', 'G-003', 'G-004'],
    unitArea: 1000,
  });
  const unitPlan = await plan(fx.id, await head(fx.id));
  for (const c of ['G-001', 'G-002', 'G-003']) await assignTo(fx.id, unitPlan, 'unit', fx.units[c]!);
  return { fx, unitPlan };
}

describe('I4 slice 9 with bil.pro_rata and prk.billing settings off: the recurring run is unchanged', () => {
  it('BIL-14 / PRK-09 (flags off): the first preview lists 3 billed units at 413,000 paise each and one NO_FEE_PLAN exception', async () => {
    const { fx } = await property();
    const run = await preview(fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(run.body.counts).toEqual({ items: 4, ready: 3, posted: 0, skipped: 0, exception: 1 });
    expect(run.body.totalMinor).toBe(1239000);
    const items = await itemsOf(run.body.id);
    const byUnit = (code: string) => items.find((i) => i.subject_id === fx.units[code]!);
    for (const code of ['G-001', 'G-002', 'G-003']) {
      expect(byUnit(code), code).toMatchObject({ state: 'ready', code: null, total: '413000' });
    }
    expect(byUnit('G-004')).toMatchObject({ state: 'exception', code: 'NO_FEE_PLAN', total: '0' });
  });

  it('BIL-14 / PRK-09 (flags off): the post invoices the 3 units gaplessly, the re-preview skips them as already invoiced', async () => {
    const { fx } = await property();
    const run = await preview(fx.id);
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const posted = await h.req('post', `${runsPath(fx.id)}/${run.body.id}/post`, {
      token: a.admin.accessToken,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(posted.status, JSON.stringify(posted.body)).toBe(202);
    await drainRunPosts(h, fx.id);
    const invoices = await sql<{ total_minor: string; subtotal_minor: string; tax_minor: string }>(
      h,
      `SELECT total_minor::text AS total_minor, subtotal_minor::text AS subtotal_minor, tax_minor::text AS tax_minor
         FROM receivables.invoice WHERE run_id = $1 ORDER BY number`,
      [run.body.id],
    );
    expect(invoices).toEqual([
      { total_minor: '413000', subtotal_minor: '350000', tax_minor: '63000' },
      { total_minor: '413000', subtotal_minor: '350000', tax_minor: '63000' },
      { total_minor: '413000', subtotal_minor: '350000', tax_minor: '63000' },
    ]);
    const after = await preview(fx.id);
    expect(after.status, JSON.stringify(after.body)).toBe(201);
    expect(after.body.counts).toEqual({ items: 4, ready: 0, posted: 0, skipped: 3, exception: 1 });
    const items = await itemsOf(after.body.id);
    expect(items.filter((i) => i.state === 'skipped').map((i) => i.code)).toEqual([
      'ALREADY_INVOICED',
      'ALREADY_INVOICED',
      'ALREADY_INVOICED',
    ]);
  });
});
