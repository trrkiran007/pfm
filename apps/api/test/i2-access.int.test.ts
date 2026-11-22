import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectStatus, parkingFixture, type Body } from './support/registry';
import { auditRows, buildWorld, createProperty, createStaff, type Persona, type World } from './support/world';

/**
 * BR-ACC-01 / NFR-08 for every endpoint family added in I2: structure, units and unit types, parking, members and
 * occupancies, join codes, join requests, family invitations and residency settings. Another tenant and another
 * property of the same tenant get 404 NOT_FOUND and an `access.denied` audit row; a resource id of one property is a 404 under
 * another property's path.
 */
let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

interface Ids {
  pid: string;
  tower: string;
  flatType: string;
  flatA: string;
  flatB: string;
  space: string;
  allotment: string;
  allotment2: string;
  run: string;
  member: string;
  occupancy: string;
  joinRequest: string;
  family: string;
}
interface Endpoint {
  readonly name: string;
  readonly method: 'get' | 'post' | 'put' | 'patch';
  readonly path: (i: Ids) => string;
  readonly body?: (i: Ids) => object;
  readonly csv?: string;
  /** Takes an id of a resource that belongs to the fixture property (used for the cross-property id check). */
  readonly resource?: boolean;
  /** The foreign id travels in the body, so a foreign property answers 400 field `must be a node of this property`. */
  readonly bodyRef?: boolean;
}

const CSV_MEMBERS =
  'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary\r\n';
const P = (i: Ids) => `/properties/${i.pid}`;
const ENDPOINTS: Endpoint[] = [
  // Structure
  { name: 'GET structure-levels', method: 'get', path: (i) => `${P(i)}/structure-levels` },
  {
    name: 'PUT structure-levels',
    method: 'put',
    path: (i) => `${P(i)}/structure-levels`,
    body: () => ({ levels: [{ level: 1, name: 'X' }] }),
  },
  { name: 'GET structure-nodes', method: 'get', path: (i) => `${P(i)}/structure-nodes` },
  { name: 'POST structure-nodes', method: 'post', path: (i) => `${P(i)}/structure-nodes`, body: () => ({ name: 'X' }) },
  {
    name: 'PATCH structure-nodes/{id}',
    method: 'patch',
    path: (i) => `${P(i)}/structure-nodes/${i.tower}`,
    body: () => ({ name: 'Y', version: 1 }),
    resource: true,
  },
  {
    name: 'POST structure-nodes/generate',
    method: 'post',
    path: (i) => `${P(i)}/structure-nodes/generate`,
    body: (i) => ({ mode: 'preview', towerNodeId: i.tower, floors: '1..2' }),
    resource: true,
    bodyRef: true,
  },
  // Unit types and units
  { name: 'GET unit-types', method: 'get', path: (i) => `${P(i)}/unit-types` },
  {
    name: 'POST unit-types',
    method: 'post',
    path: (i) => `${P(i)}/unit-types`,
    body: () => ({ name: 'Zed', kind: 'flat' }),
  },
  {
    name: 'PATCH unit-types/{id}',
    method: 'patch',
    path: (i) => `${P(i)}/unit-types/${i.flatType}`,
    body: () => ({ name: 'Q', version: 1 }),
    resource: true,
  },
  { name: 'GET units', method: 'get', path: (i) => `${P(i)}/units` },
  {
    name: 'POST units',
    method: 'post',
    path: (i) => `${P(i)}/units`,
    body: (i) => ({ code: 'Z-1', unitTypeId: i.flatType, structureNodeId: null }),
  },
  { name: 'GET units/{id}', method: 'get', path: (i) => `${P(i)}/units/${i.flatA}`, resource: true },
  {
    name: 'PATCH units/{id}',
    method: 'patch',
    path: (i) => `${P(i)}/units/${i.flatA}`,
    body: () => ({ status: 'vacant', version: 1 }),
    resource: true,
  },
  { name: 'GET units/import-template', method: 'get', path: (i) => `${P(i)}/units/import-template` },
  {
    name: 'POST units/import',
    method: 'post',
    path: (i) => `${P(i)}/units/import`,
    csv: 'code,unitType\r\nZ-9,Flat\r\n',
  },
  // Parking
  { name: 'GET parking/spaces', method: 'get', path: (i) => `${P(i)}/parking/spaces` },
  {
    name: 'POST parking/spaces/generate',
    method: 'post',
    path: (i) => `${P(i)}/parking/spaces/generate`,
    body: (i) => ({
      mode: 'preview',
      towerNodeIds: [i.tower],
      levels: 'B1..B1',
      unitTypeId: i.flatType,
      pattern: 'P-{floor}{nn}',
      positionsPerLevel: 1,
    }),
  },
  {
    name: 'PATCH parking/spaces/{id}',
    method: 'patch',
    path: (i) => `${P(i)}/parking/spaces/${i.space}`,
    body: () => ({ unlock: true, version: 1 }),
    resource: true,
  },
  {
    name: 'PUT parking/entitlements',
    method: 'put',
    path: (i) => `${P(i)}/parking/entitlements`,
    body: () => ({ entitlements: [] }),
  },
  { name: 'GET parking/allotments', method: 'get', path: (i) => `${P(i)}/parking/allotments` },
  {
    name: 'POST parking/allotments',
    method: 'post',
    path: (i) => `${P(i)}/parking/allotments`,
    body: (i) => ({ spaceUnitId: i.space, unitId: i.flatA }),
    resource: true,
  },
  {
    name: 'POST parking/allotments/{id}/release',
    method: 'post',
    path: (i) => `${P(i)}/parking/allotments/${i.allotment}/release`,
    body: () => ({ reason: 'x' }),
    resource: true,
  },
  {
    name: 'POST parking/allotments/swap',
    method: 'post',
    path: (i) => `${P(i)}/parking/allotments/swap`,
    body: (i) => ({ firstAllotmentId: i.allotment, secondAllotmentId: i.allotment2, reason: 'x' }),
    resource: true,
  },
  {
    name: 'POST parking/allotments/import',
    method: 'post',
    path: (i) => `${P(i)}/parking/allotments/import`,
    csv: 'spaceCode,flatCode\r\n',
  },
  {
    name: 'POST parking/draws',
    method: 'post',
    path: (i) => `${P(i)}/parking/draws`,
    body: (i) => ({ towerIds: [i.tower] }),
    resource: true,
    bodyRef: true,
  },
  { name: 'GET parking/draws/{id}', method: 'get', path: (i) => `${P(i)}/parking/draws/${i.run}`, resource: true },
  {
    name: 'POST parking/draws/{id}/confirm',
    method: 'post',
    path: (i) => `${P(i)}/parking/draws/${i.run}/confirm`,
    body: () => ({}),
    resource: true,
  },
  // Members and occupancies
  { name: 'GET members', method: 'get', path: (i) => `${P(i)}/members` },
  {
    name: 'POST members',
    method: 'post',
    path: (i) => `${P(i)}/members`,
    body: () => ({ name: 'Intruder', mobile: '+919700000001' }),
  },
  { name: 'GET members/{id}', method: 'get', path: (i) => `${P(i)}/members/${i.member}`, resource: true },
  {
    name: 'PATCH members/{id}',
    method: 'patch',
    path: (i) => `${P(i)}/members/${i.member}`,
    body: () => ({ name: 'Changed', version: 1 }),
    resource: true,
  },
  {
    name: 'POST members/{id}/status',
    method: 'post',
    path: (i) => `${P(i)}/members/${i.member}/status`,
    body: () => ({ status: 'active', version: 1 }),
    resource: true,
  },
  { name: 'POST members/import', method: 'post', path: (i) => `${P(i)}/members/import`, csv: CSV_MEMBERS },
  {
    name: 'GET units/{id}/occupancies',
    method: 'get',
    path: (i) => `${P(i)}/units/${i.flatA}/occupancies`,
    resource: true,
  },
  {
    name: 'POST units/{id}/occupancies',
    method: 'post',
    path: (i) => `${P(i)}/units/${i.flatA}/occupancies`,
    body: (i) => ({ memberId: i.member, type: 'owner', startDate: '2026-01-01', isPrimary: false }),
    resource: true,
  },
  {
    name: 'POST occupancies/{id}/end',
    method: 'post',
    path: (i) => `${P(i)}/occupancies/${i.occupancy}/end`,
    body: () => ({ endDate: '2026-12-01', version: 1 }),
    resource: true,
  },
  {
    name: 'POST units/{id}/primary-contact',
    method: 'post',
    path: (i) => `${P(i)}/units/${i.flatA}/primary-contact`,
    body: (i) => ({ memberId: i.member, effectiveDate: '2026-01-02' }),
    resource: true,
  },
  // Join codes, join requests, family invitations, settings
  { name: 'GET join-code', method: 'get', path: (i) => `${P(i)}/join-code` },
  { name: 'POST join-code', method: 'post', path: (i) => `${P(i)}/join-code`, body: () => ({}) },
  {
    name: 'POST join-code/disable',
    method: 'post',
    path: (i) => `${P(i)}/join-code/disable`,
    body: () => ({ version: 1 }),
  },
  { name: 'GET join-requests', method: 'get', path: (i) => `${P(i)}/join-requests` },
  {
    name: 'POST join-requests/{id}/approve',
    method: 'post',
    path: (i) => `${P(i)}/join-requests/${i.joinRequest}/approve`,
    body: () => ({ version: 1 }),
    resource: true,
  },
  {
    name: 'POST join-requests/{id}/reject',
    method: 'post',
    path: (i) => `${P(i)}/join-requests/${i.joinRequest}/reject`,
    body: () => ({ version: 1, reason: 'x' }),
    resource: true,
  },
  { name: 'GET family-invitations', method: 'get', path: (i) => `${P(i)}/family-invitations` },
  {
    name: 'POST family-invitations/{id}/approve',
    method: 'post',
    path: (i) => `${P(i)}/family-invitations/${i.family}/approve`,
    body: () => ({ version: 1 }),
    resource: true,
  },
  {
    name: 'POST family-invitations/{id}/reject',
    method: 'post',
    path: (i) => `${P(i)}/family-invitations/${i.family}/reject`,
    body: () => ({ version: 1 }),
    resource: true,
  },
  { name: 'GET residency-settings', method: 'get', path: (i) => `${P(i)}/residency-settings` },
  {
    name: 'PATCH residency-settings',
    method: 'patch',
    path: (i) => `${P(i)}/residency-settings`,
    body: () => ({ familyInvitesRequireApproval: false }),
  },
];

let fx: Ids;
let other: string; // a second residential property of the same tenant
let sameTenantOutsider: Persona; // property manager of `other` only
let betaConsumer: Persona;

const call = (e: Endpoint, i: Ids, token: string, pidOverride?: string) => {
  const path = e.path(i).replace(`/properties/${i.pid}`, `/properties/${pidOverride ?? i.pid}`);
  if (e.csv !== undefined) return h.req(e.method, path, { token, headers: { 'content-type': 'text/csv' } }).send(e.csv);
  return h.req(e.method, path, { token, ...(e.body ? { body: e.body(i) } : {}) });
};
const denials = async (userId: string) =>
  (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;

beforeAll(async () => {
  const tok = w.alpha.admin.accessToken;
  const pid = await createProperty(h, tok, 'Access Fixture');
  other = await createProperty(h, tok, 'Access Other');
  const park = await parkingFixture(h, tok, pid, [{ name: 'AC', floors: 'B1..1', positions: 1, spaces: 2 }]);
  const flatA = park.flats['AC-G01']!;
  const flatB = park.flats['AC-101']!;
  const spaces = Object.values(park.spaces);
  await expectStatus(
    await h.put(`/properties/${pid}/parking/entitlements`, tok, {
      entitlements: [
        { scope: 'unit_type', scopeId: park.flatTypeId, spaces: 1, requiresAccessible: false, requiresEv: false },
      ],
    }),
    200,
  );
  const run = await expectStatus(
    await h.post(`/properties/${pid}/parking/draws`, tok, { towerIds: [park.towers.AC], seed: 1 }),
    201,
  );
  const a1 = await expectStatus(
    await h.post(`/properties/${pid}/parking/allotments`, tok, { spaceUnitId: spaces[0], unitId: flatA }),
    201,
  );
  const a2 = await expectStatus(
    await h.post(`/properties/${pid}/parking/allotments`, tok, { spaceUnitId: spaces[1], unitId: flatB }),
    201,
  );
  const member = await expectStatus(
    await h.post(`/properties/${pid}/members`, tok, { name: 'Fixture Member', mobile: '+919700000100' }),
    201,
  );
  const occupancy = await expectStatus(
    await h.post(`/properties/${pid}/units/${flatA}/occupancies`, tok, {
      memberId: member.id,
      type: 'owner',
      startDate: '2026-01-01',
      isPrimary: true,
    }),
    201,
  );
  const code = (await expectStatus(await h.post(`/properties/${pid}/join-code`, tok, {}), 200)).code as string;
  betaConsumer = await createStaff(h, w.beta.admin.accessToken, 'CONSUMER', [w.beta.p1], 'access-resident');
  const request = await expectStatus(
    await h.post('/join-requests', betaConsumer.accessToken, { code, name: 'Wants In', mobile: '+919700000101' }),
    201,
  );
  sameTenantOutsider = await createStaff(h, tok, 'PROPERTY_MANAGER', [other], 'outsider-pm');
  fx = {
    pid,
    tower: park.towers.AC!,
    flatType: park.flatTypeId,
    flatA,
    flatB,
    space: spaces[0]!,
    allotment: a1.id,
    allotment2: a2.id,
    run: run.id,
    member: member.id,
    occupancy: occupancy.id,
    joinRequest: request.id,
    family: h.ids.next(),
  };
}, 240_000);

describe('BR-ACC-01 / NFR-08 another tenant gets 404 and an access.denied row on every I2 endpoint', () => {
  it('NFR-08: Given Beta staff, When each I2 endpoint of an Alpha property is called, Then 404 NOT_FOUND, an access.denied row is written and nothing changes', async () => {
    const intruder = w.beta.admin;
    const failures: string[] = [];
    for (const e of ENDPOINTS) {
      const before = await denials(intruder.userId);
      const res = await call(e, fx, intruder.accessToken);
      const after = await denials(intruder.userId);
      if (res.status !== 404 || res.body?.error?.code !== 'NOT_FOUND')
        failures.push(`${e.name}: ${res.status} ${JSON.stringify(res.body).slice(0, 120)}`);
      else if (after <= before) failures.push(`${e.name}: 404 but no access.denied row`);
    }
    expect(failures).toEqual([]);
    // Nothing of Alpha's fixture changed.
    const unit = await expectStatus(
      await h.get(`/properties/${fx.pid}/units/${fx.flatA}`, w.alpha.admin.accessToken),
      200,
    );
    expect(unit.version).toBe(1);
    const mem = await expectStatus(
      await h.get(`/properties/${fx.pid}/members/${fx.member}`, w.alpha.admin.accessToken),
      200,
    );
    expect(mem).toMatchObject({ name: 'Fixture Member', version: 1 });
  });

  it('NFR-08: Given a Beta consumer, When they call staff endpoints of an Alpha property, Then 404 or 403 and never any data', async () => {
    for (const e of ENDPOINTS.filter((x) => x.method === 'get')) {
      const res = await call(e, fx, betaConsumer.accessToken);
      expect([403, 404], e.name).toContain(res.status);
      expect(JSON.stringify(res.body), e.name).not.toContain('Fixture Member');
    }
  });
});

describe('BR-ACC-01 another property of the same tenant gets 404 and an access.denied row on every I2 endpoint', () => {
  it('BR-ACC-01: Given a property manager of another property, When each I2 endpoint is called, Then 404 NOT_FOUND and an access.denied row', async () => {
    const failures: string[] = [];
    for (const e of ENDPOINTS) {
      const before = await denials(sameTenantOutsider.userId);
      const res = await call(e, fx, sameTenantOutsider.accessToken);
      const after = await denials(sameTenantOutsider.userId);
      if (res.status !== 404 || res.body?.error?.code !== 'NOT_FOUND')
        failures.push(`${e.name}: ${res.status} ${JSON.stringify(res.body).slice(0, 120)}`);
      else if (after <= before) failures.push(`${e.name}: 404 but no access.denied row`);
    }
    expect(failures).toEqual([]);
  });

  it('BR-ACC-01: Given staff of Alpha p1 only, When they call the I2 endpoints of Alpha p2, Then 404 as well (the world personas)', async () => {
    const failures: string[] = [];
    for (const e of ENDPOINTS) {
      const res = await call(e, fx, w.alpha.pm.accessToken);
      if (res.status !== 404) failures.push(`${e.name}: ${res.status}`);
    }
    expect(failures).toEqual([]);
  });
});

describe('BR-ACC-01 an id of one property is a 404 under the path of another property', () => {
  it('BR-ACC-01: Given a tenant admin, When ids of property A are used under property B, Then every resource endpoint answers 404 NOT_FOUND (400 for a foreign id in a body)', async () => {
    const tok = w.alpha.admin.accessToken;
    const failures: string[] = [];
    for (const e of ENDPOINTS.filter((x) => x.resource)) {
      const res = await call(e, fx, tok, other);
      // Property B has the modules but none of A's records: 404 for a path id, 400 naming the field for a body id
      // (never 403, 200 or 500).
      if (res.status !== (e.bodyRef ? 400 : 404))
        failures.push(`${e.name}: ${res.status} ${JSON.stringify(res.body).slice(0, 150)}`);
    }
    expect(failures).toEqual([]);
    // A's records are untouched.
    const run: Body = await expectStatus(await h.get(`/properties/${fx.pid}/parking/draws/${fx.run}`, tok), 200);
    expect(run.status).toBe('previewed');
    const active = await expectStatus(await h.get(`/properties/${fx.pid}/parking/allotments`, tok), 200);
    expect(active.items.map((x: { id: string }) => x.id).sort()).toEqual([fx.allotment, fx.allotment2].sort());
  });

  it('BR-ACC-01: Given the owner of the same ids, When they use their own property path, Then the same endpoints work (the 404s above are about the path, not the id)', async () => {
    const tok = w.alpha.admin.accessToken;
    for (const e of ENDPOINTS.filter((x) => x.method === 'get' && x.resource)) {
      const res = await call(e, fx, tok);
      expect(res.status, e.name).toBe(200);
    }
  });
});

describe('NFR-08 both tenants have the same record shapes (no cross-tenant identifier reuse)', () => {
  it('NFR-08: Given Beta creating records with the same codes and mobiles as Alpha, When listed, Then each tenant sees only its own', async () => {
    const tok = w.beta.admin.accessToken;
    const pid = await createProperty(h, tok, 'Beta Mirror');
    const type = await expectStatus(
      await h.post(`/properties/${pid}/unit-types`, tok, { name: 'Flat', kind: 'flat' }),
      201,
    );
    await expectStatus(
      await h.post(`/properties/${pid}/units`, tok, { code: 'AC-G01', unitTypeId: type.id, structureNodeId: null }),
      201,
    );
    await expectStatus(
      await h.post(`/properties/${pid}/members`, tok, { name: 'Beta Member', mobile: '+919700000100' }),
      201,
    );
    const alphaUnits = await expectStatus(await h.get(`/properties/${fx.pid}/units`, w.alpha.admin.accessToken), 200);
    const betaUnits = await expectStatus(await h.get(`/properties/${pid}/units`, tok), 200);
    expect(alphaUnits.items.map((u: { id: string }) => u.id)).not.toContain(betaUnits.items[0].id);
    expect(betaUnits.items).toHaveLength(1);
    const alphaMembers = await expectStatus(
      await h.get(`/properties/${fx.pid}/members`, w.alpha.admin.accessToken),
      200,
    );
    expect(alphaMembers.items.map((m: { name: string }) => m.name)).not.toContain('Beta Member');
  });
});
