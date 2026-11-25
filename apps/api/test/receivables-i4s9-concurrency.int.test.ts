import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, twentiethOfThisMonth, type Harness } from './support/harness';
import { makeProperty, newKey, sql, type PropertyFixture } from './support/receivables-s2';
import { buildWorld, type TenantWorld, type World } from './support/world';
import { drainRunPosts } from './support/e2e-worker';

/**
 * I4 slice 9 R3 (BR-BIL-01, BIL-14): with pro-rata on, two concurrent previews of one period give one live run, and two
 * concurrent posts of it invoice each moved-in account exactly once. Both answers are checked against the database.
 */
let h: Harness;
let w: World;
let a: TenantWorld;

beforeAll(async () => {
  h = await startHarness();
  // Pinned before any token is issued, so move-in days never depend on the real date (CLAUDE.md section 13).
  h.clock.setAt(twentiethOfThisMonth());
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

const periodOf = () => {
  const now = h.clock.now();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const moveDay = 16;
  return {
    start: `${y}-${String(m).padStart(2, '0')}-01`,
    move: `${y}-${String(m).padStart(2, '0')}-${String(moveDay).padStart(2, '0')}`,
  };
};

async function property(): Promise<{ fx: PropertyFixture }> {
  const fx = await makeProperty(h, a.admin.accessToken, `S9 race ${h.ids.next().slice(-6)}`, {
    unitCodes: ['R-001', 'R-002', 'R-003'],
    unitArea: 1000,
  });
  const head = await h.post(`/properties/${fx.id}/charge-heads`, a.admin.accessToken, {
    name: `S9 race head ${h.ids.next().slice(-6)}`,
    taxRateBp: 1800,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 1,
  });
  expect(head.status, JSON.stringify(head.body)).toBe(201);
  const plan = await h.post(`/properties/${fx.id}/fee-plans`, a.admin.accessToken, {
    name: `S9 race plan ${h.ids.next().slice(-6)}`,
    cycle: 'monthly',
    lines: [{ kind: 'fixed', chargeHeadId: head.body.id, amountMinor: 50000 }],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(201);
  for (const c of ['R-001', 'R-002', 'R-003']) {
    const r = await h.post(`/properties/${fx.id}/fee-plan-assignments`, a.admin.accessToken, {
      feePlanId: plan.body.id,
      targetType: 'unit',
      targetId: fx.units[c]!,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  }
  // Two flats move in during the period (the registry marks them occupied); the third stays vacant and is skipped.
  const settings = await h.patch(`/properties/${fx.id}/billing-settings`, a.admin.accessToken, {
    version: 1,
    skipVacantUnits: true,
    proRataEnabled: true,
  });
  expect(settings.status, JSON.stringify(settings.body)).toBe(200);
  return { fx };
}

const preview = (p: string, period: string) =>
  h.req('post', `/properties/${p}/invoice-runs`, {
    token: a.admin.accessToken,
    body: { kind: 'recurring', period },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const invoicesByUnit = (runId: string) =>
  sql<{ unit_id: string; n: string }>(
    h,
    `SELECT ba.unit_id::text AS unit_id, count(*)::text AS n
       FROM receivables.invoice i JOIN receivables.billable_account ba ON ba.id = i.account_id
      WHERE i.run_id = $1 GROUP BY ba.unit_id`,
    [runId],
  );

describe('BR-BIL-01 @concurrency a pro-rated period is invoiced once per account under parallel requests', () => {
  it('BR-BIL-01 @concurrency (BIL-14): two parallel previews of one period give one live run; its posting invoices each moved-in flat exactly once', async () => {
    const { fx } = await property();
    const period = periodOf();
    await h.patch(`/properties/${fx.id}/units/${fx.units['R-001']!}`, a.admin.accessToken, {
      status: 'occupied',
      version: 1,
    });
    await h.patch(`/properties/${fx.id}/units/${fx.units['R-002']!}`, a.admin.accessToken, {
      status: 'occupied',
      version: 1,
    });
    for (const code of ['R-001', 'R-002']) {
      const member = h.ids.next();
      await sql(
        h,
        `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
        [member, a.tenantId, fx.id, `S9 race ${code}`, `${member}@example.test`],
      );
      const occ = await h.post(`/properties/${fx.id}/units/${fx.units[code]!}/occupancies`, a.admin.accessToken, {
        memberId: member,
        type: 'owner',
        startDate: period.move,
        isPrimary: true,
      });
      expect(occ.status, JSON.stringify(occ.body)).toBe(201);
    }

    const [x, y] = await Promise.all([preview(fx.id, period.start), preview(fx.id, period.start)]);
    const statuses = [x.status, y.status].sort();
    expect(statuses[0]).toBe(201);
    expect(statuses[1]).not.toBe(201);
    const winner = x.status === 201 ? x : y;

    const posted = await Promise.all([
      h.req('post', `/properties/${fx.id}/invoice-runs/${winner.body.id}/post`, {
        token: a.admin.accessToken,
        body: { version: winner.body.version },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      h.req('post', `/properties/${fx.id}/invoice-runs/${winner.body.id}/post`, {
        token: a.admin.accessToken,
        body: { version: winner.body.version },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
    ]);
    for (const p of posted) expect([202, 409, 422]).toContain(p.status);
    await drainRunPosts(h, fx.id);

    const perUnit = await invoicesByUnit(winner.body.id);
    expect(perUnit.map((r) => r.n).sort()).toEqual(['1', '1']);
    expect(perUnit.map((r) => r.unit_id).sort()).toEqual([fx.units['R-001']!, fx.units['R-002']!].sort());
    const all = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE tenant_id = $1 AND property_id = $2`,
      [a.tenantId, fx.id],
    );
    expect(all[0]?.n).toBe('2');
  });
});
