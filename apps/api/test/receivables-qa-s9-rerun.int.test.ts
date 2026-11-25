import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, twentiethOfThisMonth, type Harness } from './support/harness';
import { drainRunPosts } from './support/e2e-worker';
import { makeProperty, newKey, sql } from './support/receivables-s2';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';

/**
 * QA probes for I4 slice 9 BR-BIL-01 with BIL-14 on (OQ-75, OQ-96): a re-run of a period after a move-in invoices only the
 * moved-in account, never re-bills an account already invoiced (whatever changed in its occupancy afterwards), and a further
 * re-run is idempotent. The clock is pinned to the 20th of the real month before any token is issued.
 *
 *   plan: fixed 33,333 on an 18% head and 12,345 on a 5% head (flat plan on the flat type).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let token: string;

beforeAll(async () => {
  h = await startHarness();
  h.clock.setAt(twentiethOfThisMonth());
  w = await buildWorld(h);
  a = w.alpha;
  token = a.admin.accessToken;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const at = (offset: number, day: number): string =>
  new Date(Date.UTC(h.clock.now().getUTCFullYear(), h.clock.now().getUTCMonth() + offset, day))
    .toISOString()
    .slice(0, 10);
const daysIn = (): number =>
  new Date(Date.UTC(h.clock.now().getUTCFullYear(), h.clock.now().getUTCMonth() + 1, 0)).getUTCDate();
const halfUp = (num: bigint, den: bigint): bigint => (2n * num + den) / (2n * den);
const LINES = [
  { amt: 33333n, bp: 1800n },
  { amt: 12345n, bp: 500n },
];
const totalFor = (occ: number, days: number): bigint =>
  LINES.reduce((t, l) => {
    const amt = occ === days ? l.amt : halfUp(l.amt * BigInt(occ), BigInt(days));
    return t + amt + halfUp(amt * l.bp, 10000n);
  }, 0n);

const setFlag = async (enabled: boolean) => {
  const r = await h.req('put', '/platform/feature-flags', {
    token: w.platformToken,
    body: { key: 'bil.pro_rata', enabled, tenantId: a.tenantId },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const member = async (p: string, name: string): Promise<string> => {
  const id = h.ids.next();
  await sql(
    h,
    `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
    [id, a.tenantId, p, name, `${id}@example.test`],
  );
  return id;
};
const occupy = async (p: string, unit: string, who: string, start: string, end?: string) => {
  const res = await h.post(`/properties/${p}/units/${unit}/occupancies`, token, {
    memberId: who,
    type: 'owner',
    startDate: start,
    ...(end ? { endDate: end } : {}),
    isPrimary: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number };
};
const preview = (p: string) =>
  h.req('post', `/properties/${p}/invoice-runs`, {
    token,
    body: { kind: 'recurring', period: at(0, 1) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const post = (p: string, run: { id: string; version: number }) =>
  h.req('post', `/properties/${p}/invoice-runs/${run.id}/post`, {
    token,
    body: { version: run.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const invoices = (p: string) =>
  sql<{ id: string; unit_id: string; number: string; total_minor: string; run_id: string }>(
    h,
    `SELECT i.id::text AS id, ba.unit_id::text AS unit_id, i.number, i.total_minor::text AS total_minor, i.run_id::text AS run_id
       FROM receivables.invoice i JOIN receivables.billable_account ba ON ba.id = i.account_id
      WHERE i.tenant_id = $1 AND i.property_id = $2 ORDER BY i.number`,
    [a.tenantId, p],
  );
const ledgerRows = async (p: string) =>
  (
    await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.ledger_entry WHERE tenant_id = $1 AND property_id = $2`,
      [a.tenantId, p],
    )
  )[0]?.n;

describe('BR-BIL-01 with BIL-14 on: a re-run after a move-in', () => {
  it('BR-BIL-01 / BIL-14: the re-run invoices only the moved-in flat, leaves posted invoices untouched, and a further re-run is idempotent', async () => {
    await setFlag(true);
    const fx = await makeProperty(h, token, `QA9 rr ${h.ids.next().slice(-6)}`, {
      unitCodes: ['A-001!', 'B-001!', 'C-001', 'D-001!'],
      unitArea: 1000,
    });
    const fixed = await h.post(`/properties/${fx.id}/charge-heads`, token, {
      name: 'QA9 rr 18',
      taxRateBp: 1800,
      hsnSac: '997212',
      ledgerCode: 'GL-4100',
      allocationPriority: 1,
    });
    const five = await h.post(`/properties/${fx.id}/charge-heads`, token, {
      name: 'QA9 rr 5',
      taxRateBp: 500,
      hsnSac: '997212',
      ledgerCode: 'GL-4100',
      allocationPriority: 2,
    });
    const plan = await h.post(`/properties/${fx.id}/fee-plans`, token, {
      name: 'QA9 rr plan',
      cycle: 'monthly',
      lines: [
        { kind: 'fixed', chargeHeadId: fixed.body.id, amountMinor: 33333 },
        { kind: 'fixed', chargeHeadId: five.body.id, amountMinor: 12345 },
      ],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    const types = await h.get(`/properties/${fx.id}/unit-types`, token);
    const flat = (types.body.items as Array<{ id: string; name: string }>).find((t) => t.name === 'Flat');
    expect(
      (
        await h.post(`/properties/${fx.id}/fee-plan-assignments`, token, {
          feePlanId: plan.body.id,
          targetType: 'unit_type',
          targetId: flat!.id,
        })
      ).status,
    ).toBe(201);
    const cur = await h.get(`/properties/${fx.id}/billing-settings`, token);
    expect(
      (
        await h.patch(`/properties/${fx.id}/billing-settings`, token, {
          version: cur.body.version,
          skipVacantUnits: true,
          proRataEnabled: true,
          roundOffEnabled: false,
        })
      ).status,
    ).toBe(200);

    const U = fx.units;
    const full = totalFor(daysIn(), daysIn()).toString();
    const before = at(-1, 1);
    await occupy(fx.id, U['A-001']!, await member(fx.id, 'QA9 rr A'), before);
    await occupy(fx.id, U['B-001']!, await member(fx.id, 'QA9 rr B'), before);
    // D has a tenant change-over before the first run: covered at the period start, so full.
    await occupy(fx.id, U['D-001']!, await member(fx.id, 'QA9 rr D1'), before, at(0, 12));
    await occupy(fx.id, U['D-001']!, await member(fx.id, 'QA9 rr D2'), at(0, 12));

    // First run: A, B and D are billed in full; C is vacant and skipped.
    const first = await preview(fx.id);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.counts).toMatchObject({ ready: 3, skipped: 1 });
    expect((await post(fx.id, first.body)).status).toBe(202);
    await drainRunPosts(h, fx.id);
    const posted = await invoices(fx.id);
    expect(posted).toHaveLength(3);
    for (const i of posted) expect(i.total_minor).toBe(full);
    const ledgerAfterFirst = await ledgerRows(fx.id);

    // After posting: a tenant change-over in A on the 18th (the old occupancy ends, a new primary starts), and C moves in on the 16th.
    const aOcc = (await h.get(`/properties/${fx.id}/units/${U['A-001']!}/occupancies`, token)).body.items as Array<{
      id: string;
      version: number;
    }>;
    const ended = await h.post(`/properties/${fx.id}/occupancies/${aOcc[0]!.id}/end`, token, {
      endDate: at(0, 18),
      version: aOcc[0]!.version,
    });
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    await occupy(fx.id, U['A-001']!, await member(fx.id, 'QA9 rr A2'), at(0, 18));
    await occupy(fx.id, U['C-001']!, await member(fx.id, 'QA9 rr C'), at(0, 16));
    const unit = await h.get(`/properties/${fx.id}/units/${U['C-001']!}`, token);
    const mark = await h.patch(`/properties/${fx.id}/units/${U['C-001']!}`, token, {
      status: 'occupied',
      version: unit.body.version,
    });
    expect(mark.status, JSON.stringify(mark.body)).toBe(200);

    const second = await preview(fx.id);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    // One flat to invoice (C); A, B and D are already invoiced and are skipped, never re-billed.
    expect(second.body.counts).toMatchObject({ ready: 1, skipped: 3, exception: 0 });
    const skipCodes = await sql<{ code: string }>(
      h,
      `SELECT code FROM receivables.invoice_run_item WHERE run_id = $1 AND state = 'skipped'`,
      [second.body.id],
    );
    expect(skipCodes.map((r) => r.code)).toEqual(['ALREADY_INVOICED', 'ALREADY_INVOICED', 'ALREADY_INVOICED']);
    expect((await post(fx.id, second.body)).status).toBe(202);
    await drainRunPosts(h, fx.id);

    const afterSecond = await invoices(fx.id);
    expect(afterSecond).toHaveLength(4);
    // The three posted invoices are exactly as they were (id, number, amount); the fourth is C's, pro-rated from the 16th.
    for (const old of posted) expect(afterSecond).toContainEqual(old);
    const mover = afterSecond.find((i) => i.unit_id === U['C-001']);
    expect(mover?.total_minor).toBe(totalFor(daysIn() - 16 + 1, daysIn()).toString());
    expect(mover?.run_id).toBe(second.body.id);
    const numbers = afterSecond.map((i) => i.number);
    expect(new Set(numbers).size).toBe(4);
    expect(Number(await ledgerRows(fx.id))).toBeGreaterThan(Number(ledgerAfterFirst));

    // A re-post of the second run invoices nothing more.
    const again = await post(fx.id, second.body);
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    await drainRunPosts(h, fx.id);
    expect(await invoices(fx.id)).toHaveLength(4);

    // A third run of the period is idempotent: nothing ready, every flat skipped as already invoiced, no invoice or ledger row added.
    const ledgerBefore = await ledgerRows(fx.id);
    const third = await preview(fx.id);
    expect(third.status, JSON.stringify(third.body)).toBe(201);
    expect(third.body.counts).toMatchObject({ ready: 0, skipped: 4, exception: 0 });
    expect(await invoices(fx.id)).toHaveLength(4);
    expect(await ledgerRows(fx.id)).toBe(ledgerBefore);
  }, 240_000);

  it('BR-BIL-01 / BIL-14: two re-runs previewed before either is posted invoice the moved-in flat once', async () => {
    await setFlag(true);
    token = await freshToken(h, a.admin);
    const fx = await makeProperty(h, token, `QA9 rr2 ${h.ids.next().slice(-6)}`, {
      unitCodes: ['M-001!'],
      unitArea: 1000,
    });
    const head = await h.post(`/properties/${fx.id}/charge-heads`, token, {
      name: 'QA9 rr2',
      taxRateBp: 1800,
      hsnSac: '997212',
      ledgerCode: 'GL-4100',
      allocationPriority: 1,
    });
    const plan = await h.post(`/properties/${fx.id}/fee-plans`, token, {
      name: 'QA9 rr2 plan',
      cycle: 'monthly',
      lines: [{ kind: 'fixed', chargeHeadId: head.body.id, amountMinor: 33333 }],
    });
    await h.post(`/properties/${fx.id}/fee-plan-assignments`, token, {
      feePlanId: plan.body.id,
      targetType: 'unit',
      targetId: fx.units['M-001']!,
    });
    const cur = await h.get(`/properties/${fx.id}/billing-settings`, token);
    await h.patch(`/properties/${fx.id}/billing-settings`, token, {
      version: cur.body.version,
      skipVacantUnits: true,
      proRataEnabled: true,
    });
    await occupy(fx.id, fx.units['M-001']!, await member(fx.id, 'QA9 rr2'), at(0, 16));
    const one = await preview(fx.id);
    expect(one.status, JSON.stringify(one.body)).toBe(201);
    const two = await preview(fx.id);
    // Whether the second preview supersedes the first or is refused, only one run may post the flat.
    const results = await Promise.all([
      post(fx.id, one.body),
      two.status === 201 ? post(fx.id, two.body) : post(fx.id, one.body),
    ]);
    expect(results.filter((r) => r.status === 202).length).toBeGreaterThanOrEqual(1);
    await drainRunPosts(h, fx.id);
    const rows = await invoices(fx.id);
    expect(rows).toHaveLength(1);
    const lineA = halfUp(33333n * BigInt(daysIn() - 15), BigInt(daysIn()));
    expect(rows[0]?.total_minor).toBe((lineA + halfUp(lineA * 1800n, 10000n)).toString());
  }, 180_000);
});
