import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, twentiethOfThisMonth, type Harness } from './support/harness';
import { makeProperty, newKey, sql } from './support/receivables-s2';
import { buildWorld, freshToken, type TenantWorld, type World } from './support/world';

/**
 * QA probes for I4 slice 9 NFR-02 read bound: a recurring preview reads the other contexts through batched published queries,
 * never one per unit. Counted at the published-query objects of property-registry and residency (every own function property
 * is wrapped by a counter for the length of one request, then restored). With pro-rata off the bound is 4 calls; with it on,
 * 5 (the fifth is the one occupancy-overlap read). The count must not grow with the number of units.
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

const setFlag = async (key: string, enabled: boolean) => {
  const r = await h.req('put', '/platform/feature-flags', {
    token: w.platformToken,
    body: { key, enabled, tenantId: a.tenantId },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};

type Fn = (...args: unknown[]) => unknown;
/** Runs `fn` while counting every call to the published queries of registry and residency; always restores them. */
async function counted<T>(fn: () => Promise<T>): Promise<{ result: T; calls: Record<string, number>; total: number }> {
  const services = h.built.services as unknown as Record<string, Record<string, Fn>>;
  const targets: Array<[string, Record<string, Fn>]> = [
    ['registry', services.registryQueries!],
    ['residency', services.residencyQueries!],
  ];
  const calls: Record<string, number> = {};
  const originals: Array<[Record<string, Fn>, string, Fn]> = [];
  for (const [label, obj] of targets) {
    for (const key of Object.keys(obj)) {
      const original = obj[key];
      if (typeof original !== 'function') continue;
      originals.push([obj, key, original]);
      obj[key] = function (this: unknown, ...args: unknown[]) {
        calls[`${label}.${key}`] = (calls[`${label}.${key}`] ?? 0) + 1;
        return original.apply(this, args);
      };
    }
  }
  try {
    const result = await fn();
    return { result, calls, total: Object.values(calls).reduce((s, n) => s + n, 0) };
  } finally {
    for (const [obj, key, original] of originals) obj[key] = original;
  }
}

async function property(units: number, movers: number): Promise<{ id: string }> {
  const codes = Array.from({ length: units }, (_, i) => `N-${String(i + 1).padStart(3, '0')}!`);
  const fx = await makeProperty(h, token, `QA9 nfr ${h.ids.next().slice(-6)}`, { unitCodes: codes, unitArea: 1000 });
  const head = await h.post(`/properties/${fx.id}/charge-heads`, token, {
    name: 'QA9 nfr head',
    taxRateBp: 1800,
    hsnSac: '997212',
    ledgerCode: 'GL-4100',
    allocationPriority: 1,
  });
  expect(head.status, JSON.stringify(head.body)).toBe(201);
  const plan = await h.post(`/properties/${fx.id}/fee-plans`, token, {
    name: 'QA9 nfr plan',
    cycle: 'monthly',
    lines: [
      { kind: 'fixed', chargeHeadId: head.body.id, amountMinor: 50000 },
      { kind: 'per_area', chargeHeadId: head.body.id, ratePerUnitMinor: 300, rateUom: 'sqft' },
    ],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(201);
  const types = await h.get(`/properties/${fx.id}/unit-types`, token);
  const flat = (types.body.items as Array<{ id: string; name: string }>).find((t) => t.name === 'Flat');
  const asg = await h.post(`/properties/${fx.id}/fee-plan-assignments`, token, {
    feePlanId: plan.body.id,
    targetType: 'unit_type',
    targetId: flat!.id,
  });
  expect(asg.status, JSON.stringify(asg.body)).toBe(201);
  // A few real move-ins, so the pro-rata read has something to return.
  for (let i = 0; i < movers; i++) {
    const who = h.ids.next();
    await sql(
      h,
      `INSERT INTO residency.member (id, tenant_id, property_id, name, email, status) VALUES ($1,$2,$3,$4,$5,'active')`,
      [who, a.tenantId, fx.id, `QA9 nfr ${i}`, `${who}@example.test`],
    );
    const occ = await h.post(
      `/properties/${fx.id}/units/${fx.units[`N-${String(i + 1).padStart(3, '0')}`]!}/occupancies`,
      token,
      {
        memberId: who,
        type: 'owner',
        startDate: at(0, 16),
        isPrimary: true,
      },
    );
    expect(occ.status, JSON.stringify(occ.body)).toBe(201);
  }
  return fx;
}
async function setSettings(p: string, body: Record<string, unknown>): Promise<void> {
  const cur = await h.get(`/properties/${p}/billing-settings`, token);
  const res = await h.patch(`/properties/${p}/billing-settings`, token, { version: cur.body.version, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
const previewOf = (p: string) =>
  h.req('post', `/properties/${p}/invoice-runs`, {
    token,
    body: { kind: 'recurring', period: at(0, 1) },
    headers: { 'Idempotency-Key': newKey(h) },
  });

describe('NFR-02 the published-query reads of a recurring preview are batched, not per unit', () => {
  it('NFR-02: a 200-unit preview with pro-rata off makes at most 4 published-query calls; flag on with the setting off or flag off with it on changes nothing', async () => {
    const fx = await property(200, 3);
    token = await freshToken(h, a.admin);
    const rows: Array<[string, boolean, boolean]> = [
      ['flag on, setting off', true, false],
      ['flag off, setting on', false, true],
      ['flag off, setting off', false, false],
    ];
    for (const [label, flag, setting] of rows) {
      // Writing the setting needs the flag on (404 FEATURE_DISABLED otherwise); the flag is then set for the measurement.
      await setFlag('bil.pro_rata', true);
      await setSettings(fx.id, { skipVacantUnits: true, proRataEnabled: setting });
      await setFlag('bil.pro_rata', flag);
      const { result, calls, total } = await counted(() => previewOf(fx.id));
      expect(result.status, `${label} ${JSON.stringify(result.body)}`).toBe(201);
      expect(result.body.counts.items, label).toBe(200);
      expect(total, `${label}: ${JSON.stringify(calls)}`).toBeGreaterThan(0);
      expect(total, `${label}: ${JSON.stringify(calls)}`).toBeLessThanOrEqual(4);
      expect(calls['residency.getOccupanciesOverlapping'], label).toBeUndefined();
      const discarded = await h.post(`/properties/${fx.id}/invoice-runs/${result.body.id}/discard`, token, {
        version: result.body.version,
      });
      expect(discarded.status, JSON.stringify(discarded.body)).toBe(200);
    }
  }, 300_000);

  it('NFR-02: a 200-unit preview with pro-rata on makes at most 5 published-query calls, one of them the single occupancy-overlap read', async () => {
    const fx = await property(200, 3);
    token = await freshToken(h, a.admin);
    await setFlag('bil.pro_rata', true);
    await setSettings(fx.id, { skipVacantUnits: true, proRataEnabled: true });
    const { result, calls, total } = await counted(() => previewOf(fx.id));
    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(total, JSON.stringify(calls)).toBeLessThanOrEqual(5);
    expect(calls['residency.getOccupanciesOverlapping'], JSON.stringify(calls)).toBe(1);
    // The probe really saw the move-ins: three flats are pro-rated.
    const prorated = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.invoice_run_item WHERE run_id = $1 AND snapshot ? 'occupancyStart'`,
      [result.body.id],
    );
    expect(prorated[0]?.n).toBe('3');
  }, 300_000);

  it('NFR-02: the number of calls does not grow with the number of units (10 units and 200 units, pro-rata on and off)', async () => {
    const small = await property(10, 2);
    const big = await property(200, 2);
    token = await freshToken(h, a.admin);
    const measure = async (p: string, flag: boolean, setting: boolean) => {
      await setFlag('bil.pro_rata', true);
      await setSettings(p, { skipVacantUnits: true, proRataEnabled: setting });
      await setFlag('bil.pro_rata', flag);
      const m = await counted(() => previewOf(p));
      expect(m.result.status, JSON.stringify(m.result.body)).toBe(201);
      await h.post(`/properties/${p}/invoice-runs/${m.result.body.id}/discard`, token, {
        version: m.result.body.version,
      });
      return m.calls;
    };
    for (const [flag, setting] of [
      [false, false],
      [true, true],
    ] as const) {
      expect(await measure(big.id, flag, setting), `flag ${flag} setting ${setting}`).toEqual(
        await measure(small.id, flag, setting),
      );
    }
  }, 300_000);
});
