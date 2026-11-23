import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { parkingFixture } from './support/registry';
import { auditRows, buildWorld, createProperty, type TenantWorld, type World } from './support/world';

/**
 * I4 slice 4 QA (BIL-01 to BIL-03, BR-BIL-02, API-01, API-08, BR-MNY-01): contract defects found by adversarial review.
 * Each test is red at bd90855 and names its expected behaviour. Defects already recorded for the fix pass are not here.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

interface Operation {
  readonly parameters?: readonly {
    readonly name?: string;
    readonly description?: string;
    readonly schema?: { description?: string };
  }[];
  readonly responses: Record<string, unknown>;
}
const document = JSON.parse(
  readFileSync(join(__dirname, '../../../packages/contracts/openapi/openapi.json'), 'utf8'),
) as {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, { properties: Record<string, { maxLength?: number }> }> };
};
const documented = (method: string, path: string): Set<number> =>
  new Set(Object.keys(document.paths[`/api/v1${path}`]?.[method]?.responses ?? {}).map(Number));

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
}, 300_000);
afterAll(async () => {
  await h?.close();
});

let serial = 0;
const next = () => ++serial;
const charge = (over: Record<string, unknown> = {}) => ({
  name: `Head ${h.ids.next().slice(-8)}`,
  taxRateBp: 1800,
  hsnSac: '997212',
  ledgerCode: 'GL-4100',
  allocationPriority: 1 + (next() % 900),
  ...over,
});
const denialsOf = async (actorId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [actorId])).length;
const fixedLine = (headId: string, amountMinor = 1000) => ({ kind: 'fixed', chargeHeadId: headId, amountMinor });
const del = (p: string, id: string, token: string) =>
  h.req('delete', `/properties/${p}/fee-plan-assignments/${id}`, { token });
const assign = (p: string, token: string, feePlanId: string, targetType: string, targetId: string) =>
  h.post(`/properties/${p}/fee-plan-assignments`, token, { feePlanId, targetType, targetId });

interface Fx {
  p: string;
  head: { id: string };
  plan: { id: string };
  member: string;
  unit: string;
}
async function fixture(label: string): Promise<Fx> {
  const t = a.admin.accessToken;
  const p = await createProperty(h, t, `${label} ${h.ids.next().slice(-6)}`);
  const fx = await parkingFixture(h, t, p, [{ name: 'Tower A', floors: 'B1..2', positions: 2, spaces: 1 }]);
  const head = await h.post(`/properties/${p}/charge-heads`, t, charge());
  expect(head.status, JSON.stringify(head.body)).toBe(201);
  const plan = await h.post(`/properties/${p}/fee-plans`, t, {
    name: `Plan ${h.ids.next().slice(-8)}`,
    cycle: 'monthly',
    lines: [fixedLine(head.body.id)],
  });
  expect(plan.status, JSON.stringify(plan.body)).toBe(201);
  const m = await h.post(`/properties/${p}/members`, t, {
    name: 'Synthetic Member',
    mobile: `+9198000${String(10000 + next()).slice(-5)}`,
  });
  expect(m.status, JSON.stringify(m.body)).toBe(201);
  return { p, head: head.body, plan: plan.body, member: m.body.id, unit: Object.values(fx.flats)[0]! };
}

describe('BIL-03 OpenAPI against runtime', () => {
  it('BIL-03: DELETE /fee-plan-assignments/{id} with a malformed id answers 400, so the operation documents 400', async () => {
    const f = await fixture('DocDel');
    const res = await del(f.p, 'not-a-uuid', a.admin.accessToken);
    expect(res.status).toBe(400);
    expect(documented('delete', '/properties/{propertyId}/fee-plan-assignments/{assignmentId}').has(400)).toBe(true);
  });

  it('BIL-01..03: every status the eleven operations return to a malformed request is documented for that operation', async () => {
    const f = await fixture('DocBattery');
    const t = a.admin.accessToken;
    const calls: Array<[string, string, string, () => Promise<{ status: number }>]> = [
      [
        'get',
        '/properties/{propertyId}/charge-heads',
        'bad limit',
        () => h.get(`/properties/${f.p}/charge-heads`, t, { limit: 0 }),
      ],
      [
        'post',
        '/properties/{propertyId}/charge-heads',
        'bad body',
        () => h.post(`/properties/${f.p}/charge-heads`, t, {}),
      ],
      [
        'get',
        '/properties/{propertyId}/charge-heads/{chargeHeadId}',
        'bad id',
        () => h.get(`/properties/${f.p}/charge-heads/zzz`, t),
      ],
      [
        'patch',
        '/properties/{propertyId}/charge-heads/{chargeHeadId}',
        'bad id',
        () => h.patch(`/properties/${f.p}/charge-heads/zzz`, t, { version: 1, name: 'x' }),
      ],
      [
        'get',
        '/properties/{propertyId}/fee-plans',
        'bad cycle',
        () => h.get(`/properties/${f.p}/fee-plans`, t, { cycle: 'weekly' }),
      ],
      ['post', '/properties/{propertyId}/fee-plans', 'bad body', () => h.post(`/properties/${f.p}/fee-plans`, t, {})],
      [
        'get',
        '/properties/{propertyId}/fee-plans/{feePlanId}',
        'bad id',
        () => h.get(`/properties/${f.p}/fee-plans/zzz`, t),
      ],
      [
        'patch',
        '/properties/{propertyId}/fee-plans/{feePlanId}',
        'bad id',
        () => h.patch(`/properties/${f.p}/fee-plans/zzz`, t, { version: 1, name: 'x' }),
      ],
      [
        'get',
        '/properties/{propertyId}/fee-plan-assignments',
        'bad type',
        () => h.get(`/properties/${f.p}/fee-plan-assignments`, t, { targetType: 'zzz' }),
      ],
      [
        'post',
        '/properties/{propertyId}/fee-plan-assignments',
        'bad body',
        () => h.post(`/properties/${f.p}/fee-plan-assignments`, t, {}),
      ],
      ['delete', '/properties/{propertyId}/fee-plan-assignments/{assignmentId}', 'bad id', () => del(f.p, 'zzz', t)],
    ];
    const undocumented: string[] = [];
    for (const [method, path, label, call] of calls) {
      const res = await call();
      if (!documented(method, path).has(res.status)) undocumented.push(`${method} ${path} ${label} -> ${res.status}`);
    }
    expect(undocumented).toEqual([]);
  });

  it('API-08: the fee-plans list documents that include=lines is the value it accepts (as include=rows is on the opening import read)', () => {
    const op = document.paths['/api/v1/properties/{propertyId}/fee-plans']!['get']!;
    const include = (op.parameters ?? []).find((p) => p.name === 'include');
    expect(`${include?.description ?? ''} ${include?.schema?.description ?? ''}`).toMatch(/lines/);
  });

  it('BIL-01: a ledger code of the documented maximum length is accepted (the schema must not allow what the domain refuses)', async () => {
    const max = document.components.schemas['CreateChargeHeadBody']!.properties['ledgerCode']!.maxLength!;
    const f = await fixture('LedgerMax');
    const res = await h.post(
      `/properties/${f.p}/charge-heads`,
      a.admin.accessToken,
      charge({ ledgerCode: 'L'.repeat(max) }),
    );
    expect(res.status, `documented maxLength ${max}: ${JSON.stringify(res.body)}`).toBe(201);
  });
});

describe('BR-MNY-01 money in the catalogue responses', () => {
  it('BR-MNY-01: a fee plan response states the currency next to its minor-unit amounts (CLAUDE.md section 7: integer minor units + currency in the API)', async () => {
    const f = await fixture('Currency');
    const plan = await h.get(`/properties/${f.p}/fee-plans/${f.plan.id}`, a.admin.accessToken);
    expect(JSON.stringify(plan.body)).toMatch(/"currency":"INR"/);
  });
});

describe('BR-BIL-02 plan resolution as an application API over the real stack', () => {
  const actorOf = (tenantId: string, userId: string) => ({
    userId,
    sessionId: h.ids.next(),
    isPlatformAdmin: false,
    activeTenantId: tenantId,
    activePropertyId: null,
    grants: [{ role: 'TENANT_ADMIN' as const, tenantId, propertyId: null }],
  });
  const resolve = (actor: ReturnType<typeof actorOf>, p: string, unitIds: string[], memberIds: string[] = []) =>
    (
      h.built.services.receivables.catalogue as unknown as {
        resolvePlans(
          a: unknown,
          p: string,
          i: unknown,
          m: unknown,
        ): Promise<{ ok: boolean; value: { members: { memberId: string }[] }; error: unknown }>;
      }
    ).resolvePlans(actor, p, { unitIds, memberIds }, { requestId: h.ids.next(), ip: null, userAgent: null });

  it('BR-BIL-02: a member the property does not hold is not answered with the property default (an unknown unit id is not answered either)', async () => {
    const f = await fixture('ResolveMember');
    const other = await fixture('ResolveMemberOther');
    const t = a.admin.accessToken;
    expect((await assign(f.p, t, f.plan.id, 'property_members', f.p)).status).toBe(201);
    const res = await resolve(actorOf(a.tenantId, a.admin.userId), f.p, [], [f.member, other.member]);
    expect(res.ok, JSON.stringify(res.error)).toBe(true);
    expect(res.value.members.map((m) => m.memberId)).toEqual([f.member]);
    const foreign = await resolve(actorOf(b.tenantId, b.admin.userId), f.p, [], [f.member]);
    expect(foreign.ok).toBe(false);
    expect(await denialsOf(b.admin.userId)).toBeGreaterThan(0);
  });
});
