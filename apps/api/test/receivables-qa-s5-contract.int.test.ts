import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { makeProperty, newKey, type PropertyFixture } from './support/receivables-s2';
import { todayIst } from './support/receivables-invariants';
import { buildWorld, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 5 QA (BIL-05, BIL-08, BR-BIL-01, OQ-66, OQ-72, API-01, API-08, NFR-08): contract and API defects found by
 * adversarial review. Each test is red at fcac009 and names its expected behaviour. Defects already recorded for the fix
 * pass are not here.
 */
let h: Harness;
let w: World;
let a: TenantWorld;

interface Operation {
  readonly responses: Record<string, unknown>;
}
const document = JSON.parse(
  readFileSync(join(__dirname, '../../../packages/contracts/openapi/openapi.json'), 'utf8'),
) as { paths: Record<string, Record<string, Operation>> };
const documented = (method: string, path: string): Set<number> =>
  new Set(Object.keys(document.paths[`/api/v1${path}`]?.[method]?.responses ?? {}).map(Number));

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

let serial = 0;
const headBody = (over: Record<string, unknown> = {}) => ({
  name: `S5 head ${h.ids.next().slice(-8)}`,
  taxRateBp: 1800,
  hsnSac: '997212',
  ledgerCode: 'GL-4100',
  allocationPriority: 1 + (++serial % 900),
  ...over,
});
async function head(p: string, over: Record<string, unknown> = {}): Promise<string> {
  const res = await h.post(`/properties/${p}/charge-heads`, a.admin.accessToken, headBody(over));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function plan(p: string, lines: unknown[]): Promise<string> {
  const res = await h.post(`/properties/${p}/fee-plans`, a.admin.accessToken, {
    name: `S5 plan ${h.ids.next().slice(-8)}`,
    cycle: 'monthly',
    lines,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function assign(p: string, feePlanId: string, targetType: string, targetId: string): Promise<string> {
  const res = await h.post(`/properties/${p}/fee-plan-assignments`, a.admin.accessToken, {
    feePlanId,
    targetType,
    targetId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

interface Sample {
  fx: PropertyFixture;
  headId: string;
  planId: string;
}
/** Three vacant units, a head and a plan on the first two. */
async function sample(codes = ['Q-001', 'Q-002', 'Q-003']): Promise<Sample> {
  const fx = await makeProperty(h, a.admin.accessToken, `S5 ${h.ids.next().slice(-6)}`, { unitCodes: codes });
  const headId = await head(fx.id);
  const planId = await plan(fx.id, [{ kind: 'fixed', chargeHeadId: headId, amountMinor: 100000 }]);
  await assign(fx.id, planId, 'unit', fx.units[codes[0]!]!);
  await assign(fx.id, planId, 'unit', fx.units[codes[1]!]!);
  return { fx, headId, planId };
}

const runsPath = (p: string) => `/properties/${p}/invoice-runs`;
const preview = (p: string, token: string, body: unknown = { kind: 'recurring' }, key = newKey(h)) =>
  h.req('post', runsPath(p), { token, body, headers: { 'Idempotency-Key': key } });
const act = (p: string, runId: string, what: 'post' | 'resume', token: string, body: unknown, key = newKey(h)) =>
  h.req('post', `${runsPath(p)}/${runId}/${what}`, { token, body, headers: { 'Idempotency-Key': key } });
const discard = (p: string, runId: string, token: string, body: unknown) =>
  h.post(`${runsPath(p)}/${runId}/discard`, token, body);
const period = () => todayIst(h);

describe('BIL-05 OpenAPI against runtime for the seven run operations', () => {
  it('BIL-05: GET /invoice-runs/{runId} with a malformed run id answers 400, so the operation documents 400', async () => {
    const { fx } = await sample();
    const res = await h.get(`${runsPath(fx.id)}/not-a-uuid`, a.admin.accessToken);
    expect(res.status).toBe(400);
    expect(documented('get', '/properties/{propertyId}/invoice-runs/{runId}').has(400)).toBe(true);
  });

  it('BIL-05: every run operation answers a documented status to a malformed path id, body or query', async () => {
    const { fx } = await sample();
    const t = a.admin.accessToken;
    const run = await preview(fx.id, t, { kind: 'recurring', period: period() });
    const rid = run.body.id as string;
    const calls: Array<[string, string, () => Promise<{ status: number }>]> = [
      ['get', '/properties/{propertyId}/invoice-runs', () => h.get(runsPath(fx.id), t, { limit: 0 })],
      ['get', '/properties/{propertyId}/invoice-runs', () => h.get(runsPath(fx.id), t, { state: 'bogus' })],
      ['get', '/properties/{propertyId}/invoice-runs', () => h.get(`/properties/zzz/invoice-runs`, t)],
      ['get', '/properties/{propertyId}/invoice-runs/{runId}', () => h.get(`${runsPath(fx.id)}/zzz`, t)],
      ['get', '/properties/{propertyId}/invoice-runs/{runId}/items', () => h.get(`${runsPath(fx.id)}/zzz/items`, t)],
      [
        'get',
        '/properties/{propertyId}/invoice-runs/{runId}/items',
        () => h.get(`${runsPath(fx.id)}/${rid}/items`, t, { state: 'bogus' }),
      ],
      [
        'get',
        '/properties/{propertyId}/invoice-runs/{runId}/items',
        () => h.get(`${runsPath(fx.id)}/${rid}/items`, t, { code: 'lower' }),
      ],
      ['post', '/properties/{propertyId}/invoice-runs', () => preview(fx.id, t, [])],
      ['post', '/properties/{propertyId}/invoice-runs', () => preview(fx.id, t, null)],
      [
        'post',
        '/properties/{propertyId}/invoice-runs/{runId}/post',
        () => act(fx.id, 'zzz', 'post', t, { version: 1 }),
      ],
      ['post', '/properties/{propertyId}/invoice-runs/{runId}/post', () => act(fx.id, rid, 'post', t, {})],
      [
        'post',
        '/properties/{propertyId}/invoice-runs/{runId}/resume',
        () => act(fx.id, rid, 'resume', t, { version: 'x' }),
      ],
      ['post', '/properties/{propertyId}/invoice-runs/{runId}/discard', () => discard(fx.id, 'zzz', t, { version: 1 })],
      ['post', '/properties/{propertyId}/invoice-runs/{runId}/discard', () => discard(fx.id, rid, t, {})],
    ];
    const undocumented: string[] = [];
    for (const [method, path, call] of calls) {
      const res = await call();
      if (!documented(method, path).has(res.status)) undocumented.push(`${method} ${path} -> ${res.status}`);
    }
    expect(undocumented).toEqual([]);
  });
});

describe('BIL-05 and BIL-08 fuzzed input is refused, never a 500 or a 413 below the documented maximum', () => {
  it('BIL-05: a period that is not a calendar day (2026-02-30, 0000-01-01) is 400, never a server error', async () => {
    const { fx } = await sample();
    const failed: string[] = [];
    for (const p of ['2026-02-30', '2026-04-31', '0000-01-01', '9999-12-31', '0001-01-01', '1900-01-01']) {
      const res = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: p });
      if (res.status >= 500) failed.push(`${p} -> ${res.status}`);
    }
    expect(failed).toEqual([]);
    const feb = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: '2026-02-30' });
    expect(feb.status).toBe(400);
  });

  it('BIL-08: a bulk body at the documented maximum of 5,000 targets is not refused as too large (413)', async () => {
    const { fx, headId } = await sample();
    const max = Array.from({ length: 5000 }, () => ({ kind: 'unit', id: h.ids.next() }));
    const res = await preview(fx.id, a.admin.accessToken, {
      kind: 'ad_hoc',
      targets: max,
      lines: [{ chargeHeadId: headId, amountMinor: 1 }],
    });
    expect(res.status, JSON.stringify(res.body).slice(0, 200)).not.toBe(413);
    expect(res.status).toBeLessThan(500);
  });

  it('BIL-08: amounts near the 2^53-1 ceiling never make a run unreadable: the preview and every later read answer below 500', async () => {
    const fx = await makeProperty(h, a.admin.accessToken, `S5 big ${h.ids.next().slice(-6)}`, {
      unitCodes: ['Q-001', 'Q-002'],
    });
    const zeroTax = await head(fx.id, { taxRateBp: 0 });
    const res = await preview(fx.id, a.admin.accessToken, {
      kind: 'ad_hoc',
      targets: [
        { kind: 'unit', id: fx.units['Q-001'] },
        { kind: 'unit', id: fx.units['Q-002'] },
      ],
      lines: [{ chargeHeadId: zeroTax, amountMinor: 6_000_000_000_000_000 }],
    });
    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBeLessThan(500);
    const list = await h.get(runsPath(fx.id), a.admin.accessToken);
    expect(list.status, 'the run list stays readable').toBe(200);
  });
});

describe('BR-BIL-04 vacant units in a recurring preview', () => {
  it('BR-BIL-04: with "skip vacant units" on, a vacant unit that has no plan is listed as skipped VACANT_SKIPPED, not as a NO_FEE_PLAN exception', async () => {
    const { fx } = await sample();
    const cur = await h.get(`/properties/${fx.id}/billing-settings`, a.admin.accessToken);
    const set = await h.patch(`/properties/${fx.id}/billing-settings`, a.admin.accessToken, {
      version: cur.body.version,
      skipVacantUnits: true,
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const run = await preview(fx.id, a.admin.accessToken, { kind: 'recurring', period: period() });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect(run.body.counts).toMatchObject({ ready: 0, skipped: 3, exception: 0 });
    const items = await h.get(`${runsPath(fx.id)}/${run.body.id}/items`, a.admin.accessToken, { state: 'skipped' });
    expect(items.body.items.map((i: { code: string }) => i.code)).toEqual([
      'VACANT_SKIPPED',
      'VACANT_SKIPPED',
      'VACANT_SKIPPED',
    ]);
  });
});
