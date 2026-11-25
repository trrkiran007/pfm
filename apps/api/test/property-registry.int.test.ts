import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { parkingFixture } from './support/registry';
import { auditRows, buildWorld, createProperty, provisionTenant, type World } from './support/world';

/** I2 property registry (PRP-01..14, PRK-01..08, PRK-10) through the API, with E2E-01 and E2E-10 shapes. */
/** API bodies are untyped JSON here; each test reads only the fields it asserts. */
type Body = ReturnType<typeof JSON.parse>;

let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const tok = () => w.alpha.admin.accessToken;
const p1 = () => w.alpha.p1;

/** Assert the status and return the parsed body (fails with the response body in the message). */
async function expectStatus(res: { status: number; body: unknown }, status: number): Promise<Body> {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body as Body;
}

/** Raw text/csv request (the CSV import contract); the JSON helpers would send `{}` as the body. */
const csvPost = (path: string, token: string, csv: string) =>
  h.req('post', path, { token, headers: { 'content-type': 'text/csv' } }).send(csv);

async function setupLevels(propertyId: string, token: string) {
  await expectStatus(
    await h.put(`/properties/${propertyId}/structure-levels`, token, {
      levels: [
        { level: 1, name: 'Tower' },
        { level: 2, name: 'Floor' },
      ],
    }),
    200,
  );
}

async function node(propertyId: string, token: string, body: object): Promise<Body> {
  return expectStatus(await h.post(`/properties/${propertyId}/structure-nodes`, token, body), 201);
}

async function unitType(propertyId: string, token: string, name: string, kind: 'flat' | 'parking' | 'other') {
  return expectStatus(await h.post(`/properties/${propertyId}/unit-types`, token, { name, kind }), 201);
}

/** Structure plus a flat per position on each floor of the range, under one tower (PRP-12 apply). */
async function generateFlats(
  propertyId: string,
  token: string,
  towerId: string,
  typeId: string,
  floors: string,
  positions: number,
) {
  return expectStatus(
    await h.post(`/properties/${propertyId}/structure-nodes/generate`, token, {
      mode: 'apply',
      towerNodeId: towerId,
      floors,
      units: { unitTypeId: typeId, pattern: '{tower}-{floor}{nn}', positionsPerFloor: positions },
    }),
    200,
  );
}

async function generateSpaces(propertyId: string, token: string, body: object) {
  return expectStatus(
    await h.post(`/properties/${propertyId}/parking/spaces/generate`, token, { mode: 'apply', ...body }),
    200,
  );
}

describe('PRP-01 / PRP-09 / PRP-10 / PRP-11 / PRP-13 structure', () => {
  it('PRP-01: the property manager sets the level names and reads them back', async () => {
    const pm = w.alpha.pm.accessToken;
    await expectStatus(
      await h.put(`/properties/${p1()}/structure-levels`, pm, { levels: [{ level: 1, name: 'Tower' }] }),
      200,
    );
    const got = await expectStatus(await h.get(`/properties/${p1()}/structure-levels`, pm), 200);
    expect(got.levels).toEqual([{ level: 1, name: 'Tower' }]);
  });

  it('PRP-09: seven levels are a 400 validation error', async () => {
    const levels = Array.from({ length: 7 }, (_, i) => ({ level: i + 1, name: `L${i + 1}` }));
    const res = await expectStatus(await h.put(`/properties/${p1()}/structure-levels`, tok(), { levels }), 400);
    expect(res.error.code).toBe('VALIDATION_FAILED');
  });

  it('PRP-01: front desk can read the structure but cannot create a node (403 FORBIDDEN)', async () => {
    await setupLevels(p1(), tok());
    const denied = await expectStatus(
      await h.post(`/properties/${p1()}/structure-nodes`, w.alpha.frontDesk.accessToken, { name: 'Tower X' }),
      403,
    );
    expect(denied.error.code).toBe('FORBIDDEN');
    await expectStatus(await h.get(`/properties/${p1()}/structure-nodes`, w.alpha.frontDesk.accessToken), 200);
  });

  it('PRP-10: a basement floor gets sortIndex and displayLabel, and lists in physical order', async () => {
    await setupLevels(p1(), tok());
    const tower = await node(p1(), tok(), { name: 'Tower Phys' });
    const b2 = await node(p1(), tok(), { name: 'B2', parentId: tower.id, floorLabel: 'B2' });
    const g = await node(p1(), tok(), { name: 'G', parentId: tower.id, floorLabel: 'G' });
    const f1 = await node(p1(), tok(), { name: '1', parentId: tower.id, floorLabel: '1' });
    expect(b2).toMatchObject({ sortIndex: -2, displayLabel: 'B2', kind: 'basement' });
    expect(g).toMatchObject({ sortIndex: 0, displayLabel: 'G', kind: 'residential_floor' });
    const list = await expectStatus(
      await h.get(`/properties/${p1()}/structure-nodes`, tok(), { parentId: tower.id }),
      200,
    );
    const ids = list.items.map((x: { id: string }) => x.id);
    expect(ids.indexOf(b2.id)).toBeLessThan(ids.indexOf(g.id));
    expect(ids.indexOf(g.id)).toBeLessThan(ids.indexOf(f1.id));
  });

  it('PRP-13: area rolls up to the parent node', async () => {
    const club = await node(p1(), tok(), { name: 'Clubhouse Rollup', area: '100.00' });
    await node(p1(), tok(), { name: 'Hall', parentId: club.id, area: '50.25' });
    const roots = await expectStatus(await h.get(`/properties/${p1()}/structure-nodes`, tok(), { level: 1 }), 200);
    const row = roots.items.find((x: { id: string }) => x.id === club.id);
    expect(row.rolledUpArea).toBe('150.25');
  });

  it('PRP-12 / PRP-11: preview writes nothing; apply creates floors and flats; no flats on a basement', async () => {
    await setupLevels(p1(), tok());
    const type = await unitType(p1(), tok(), 'Flat Gen', 'flat');
    const tower = await node(p1(), tok(), { name: 'Tower Gen' });
    const body = {
      towerNodeId: tower.id,
      floors: 'B1..2',
      units: { unitTypeId: type.id, pattern: '{tower}-{floor}{nn}', positionsPerFloor: 2 },
    };
    const preview = await expectStatus(
      await h.post(`/properties/${p1()}/structure-nodes/generate`, tok(), { ...body, mode: 'preview' }),
      200,
    );
    expect(preview.skippedBasementFloors).toEqual(['B1']);
    expect(preview.codes.map((c: { code: string }) => c.code)).toEqual([
      'Tower Gen-G01',
      'Tower Gen-G02',
      'Tower Gen-101',
      'Tower Gen-102',
      'Tower Gen-201',
      'Tower Gen-202',
    ]);
    const none = await expectStatus(await h.get(`/properties/${p1()}/units`, tok(), { code: 'Tower Gen' }), 200);
    expect(none.items).toHaveLength(0);
    const applied = await expectStatus(
      await h.post(`/properties/${p1()}/structure-nodes/generate`, tok(), { ...body, mode: 'apply' }),
      200,
    );
    expect(applied.created).toEqual({ floors: 4, units: 6 });
    const again = await h.post(`/properties/${p1()}/structure-nodes/generate`, tok(), { ...body, mode: 'apply' });
    expect(again.status).toBe(409);
  });
});

describe('PRP-02 / PRP-03 / PRP-05 / PRP-06 / PRP-07 / PRP-14 units', () => {
  it('PRP-02: a flat with area in sq ft, and the detail with empty occupant and dues sections', async () => {
    const type = await unitType(p1(), tok(), 'Flat Detail', 'flat');
    const created = await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), {
        code: 'D-101',
        unitTypeId: type.id,
        structureNodeId: null,
        area: '1250.5',
        areaUom: 'sqft',
        bedrooms: 3,
        status: 'vacant',
        customAttributes: { balcony: true, facing: 'east' },
      }),
      201,
    );
    expect(created).toMatchObject({ code: 'D-101', area: '1250.50', areaUom: 'sqft', bedrooms: 3, version: 1 });
    const detail = await expectStatus(await h.get(`/properties/${p1()}/units/${created.id}`, tok()), 200);
    expect(detail).toMatchObject({ occupants: [], invoices: [], payments: [], bookings: [], communications: [] });
  });

  it('PRP-02: an area without a unit of measure is a 400', async () => {
    const type = await unitType(p1(), tok(), 'Flat Area', 'flat');
    const res = await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), {
        code: 'AR-1',
        unitTypeId: type.id,
        structureNodeId: null,
        area: '900',
      }),
      400,
    );
    expect(res.error.code).toBe('VALIDATION_FAILED');
  });

  it('PRP-05: a unit code is unique per property, case-insensitively', async () => {
    const type = await unitType(p1(), tok(), 'Flat Unique', 'flat');
    await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), { code: 'UQ-1', unitTypeId: type.id, structureNodeId: null }),
      201,
    );
    const dup = await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), { code: 'uq-1', unitTypeId: type.id, structureNodeId: null }),
      400,
    );
    expect(dup.error.details[0].field).toBe('code');
  });

  it('PRP-06: filters by code prefix and by structure node including its descendants', async () => {
    const type = await unitType(p1(), tok(), 'Flat Filter', 'flat');
    const tower = await node(p1(), tok(), { name: 'Tower Filter' });
    const floor = await node(p1(), tok(), { name: '3', parentId: tower.id, floorLabel: '3' });
    await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), {
        code: 'FT-301',
        unitTypeId: type.id,
        structureNodeId: floor.id,
      }),
      201,
    );
    await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), { code: 'FT-999', unitTypeId: type.id, structureNodeId: null }),
      201,
    );
    const byCode = await expectStatus(await h.get(`/properties/${p1()}/units`, tok(), { code: 'ft-3' }), 200);
    expect(byCode.items.map((u: { code: string }) => u.code)).toEqual(['FT-301']);
    const byTower = await expectStatus(
      await h.get(`/properties/${p1()}/units`, tok(), { structureNodeId: tower.id }),
      200,
    );
    expect(byTower.items.map((u: { code: string }) => u.code)).toEqual(['FT-301']);
  });

  it('PRP-02: a stale version is a 409 VERSION_CONFLICT', async () => {
    const type = await unitType(p1(), tok(), 'Flat Version', 'flat');
    const u = await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), { code: 'VC-1', unitTypeId: type.id, structureNodeId: null }),
      201,
    );
    await expectStatus(
      await h.patch(`/properties/${p1()}/units/${u.id}`, tok(), { status: 'occupied', version: 1 }),
      200,
    );
    const stale = await expectStatus(
      await h.patch(`/properties/${p1()}/units/${u.id}`, tok(), { status: 'blocked', version: 1 }),
      409,
    );
    expect(stale.error.code).toBe('VERSION_CONFLICT');
  });

  it('PRP-14: a unit can name a parent unit; a parent from another property is rejected', async () => {
    const type = await unitType(p1(), tok(), 'Flat Parent', 'flat');
    const parent = await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), { code: 'PU-1', unitTypeId: type.id, structureNodeId: null }),
      201,
    );
    const child = await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), {
        code: 'PU-2',
        unitTypeId: type.id,
        structureNodeId: null,
        parentUnitId: parent.id,
      }),
      201,
    );
    expect(child.parentUnitId).toBe(parent.id);
    const other = await createProperty(h, tok(), 'Other Parent Prop');
    await setupLevels(other, tok());
    const otherType = await unitType(other, tok(), 'Flat Other', 'flat');
    const foreign = await expectStatus(
      await h.post(`/properties/${other}/units`, tok(), {
        code: 'OP-1',
        unitTypeId: otherType.id,
        structureNodeId: null,
      }),
      201,
    );
    const res = await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), {
        code: 'PU-3',
        unitTypeId: type.id,
        structureNodeId: null,
        parentUnitId: foreign.id,
      }),
      400,
    );
    expect(res.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('PRP-04 CSV import of units', () => {
  it('PRP-04: the template downloads as text/csv with the header row', async () => {
    const res = await h.get(`/properties/${p1()}/units/import-template`, tok());
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.text.split('\r\n')[0]).toBe('code,unitType,structurePath,area,areaUom,bedrooms,status');
  });

  it('PRP-04: a dry run validates every row and writes nothing', async () => {
    const pid = await createProperty(h, tok(), 'Dry Run Prop');
    await setupLevels(pid, tok());
    await node(pid, tok(), { name: 'Tower CSV' });
    await unitType(pid, tok(), 'Flat CSV', 'flat');
    const csv = [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      'CSV-1,Flat CSV,Tower CSV,,,,',
      'CSV-2,Flat CSV,Tower Nope,,,,',
    ].join('\r\n');
    const res = await expectStatus(await csvPost(`/properties/${pid}/units/import?dryRun=true`, tok(), csv), 200);
    expect(res).toMatchObject({ dryRun: true, total: 2, valid: 1, created: 0 });
    expect(res.errors).toEqual([expect.objectContaining({ line: 3, field: 'structurePath' })]);
    const after = await expectStatus(await h.get(`/properties/${pid}/units`, tok()), 200);
    expect(after.items).toHaveLength(0);
  });

  it('E2E-01: 200 rows with 3 deliberate errors: exactly 3 are reported, the rest load', async () => {
    const pid = await createProperty(h, tok(), 'E2E-01 Property');
    await setupLevels(pid, tok());
    await node(pid, tok(), { name: 'Block' });
    await unitType(pid, tok(), 'Flat', 'flat');
    const rows = Array.from({ length: 200 }, (_, i) => `E-${i + 1},Flat,Block,,,,`);
    rows[10] = 'E-1,Flat,Block,,,,'; // duplicate code in the file
    rows[60] = 'E-61,Shed,Block,,,,'; // unknown unit type
    rows[120] = ',Flat,Block,,,,'; // missing code
    const csv = ['code,unitType,structurePath,area,areaUom,bedrooms,status', ...rows].join('\r\n');
    const res = await expectStatus(await csvPost(`/properties/${pid}/units/import`, tok(), csv), 200);
    expect(res.errors).toHaveLength(3);
    expect(res.created).toBe(197);
  });
});

describe('ORG-06 plan limits', () => {
  it('ORG-06: an import that would exceed the unit limit is rejected as a whole (422 PLAN_LIMIT_REACHED)', async () => {
    const t = await provisionTenant(h, w.platformToken, { name: 'Limit Import', plan: 'GROWTH' });
    await h.db.superPool.query(
      `UPDATE tenancy.plan SET limits = jsonb_set(limits, '{units}', '2') WHERE code = 'GROWTH'`,
    );
    try {
      const pid = await createProperty(h, t.admin.accessToken, 'Limit Import Prop');
      await setupLevels(pid, t.admin.accessToken);
      await node(pid, t.admin.accessToken, { name: 'Block L' });
      await unitType(pid, t.admin.accessToken, 'Flat', 'flat');
      const csv = ['code,unitType,structurePath', 'L-1,Flat,Block L', 'L-2,Flat,Block L', 'L-3,Flat,Block L'].join(
        '\r\n',
      );
      const res = await expectStatus(await csvPost(`/properties/${pid}/units/import`, t.admin.accessToken, csv), 422);
      expect(res.error.code).toBe('PLAN_LIMIT_REACHED');
    } finally {
      await h.db.superPool.query(
        `UPDATE tenancy.plan SET limits = jsonb_set(limits, '{units}', '10000') WHERE code = 'GROWTH'`,
      );
    }
  });

  it('@concurrency ORG-06: six parallel unit creates at a limit of three give exactly three successes', async () => {
    const t = await provisionTenant(h, w.platformToken, { name: 'Parallel Limit', plan: 'GROWTH' });
    await h.db.superPool.query(
      `UPDATE tenancy.plan SET limits = jsonb_set(limits, '{units}', '3') WHERE code = 'GROWTH'`,
    );
    try {
      const pid = await createProperty(h, t.admin.accessToken, 'Parallel Prop');
      await setupLevels(pid, t.admin.accessToken);
      const type = await unitType(pid, t.admin.accessToken, 'Flat', 'flat');
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          h.post(`/properties/${pid}/units`, t.admin.accessToken, {
            code: `PL-${i}`,
            unitTypeId: type.id,
            structureNodeId: null,
          }),
        ),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 201)).toHaveLength(3);
      expect(statuses.filter((s) => s === 422)).toHaveLength(3);
    } finally {
      await h.db.superPool.query(
        `UPDATE tenancy.plan SET limits = jsonb_set(limits, '{units}', '10000') WHERE code = 'GROWTH'`,
      );
    }
  });
});

describe('BR-ACC-01 / BR-ACC-02 / ORG-04 authorisation, isolation and modules', () => {
  it('BR-ACC-01: a property manager of property 1 asking for property 2 gets 404 and an access.denied row', async () => {
    const before = (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [w.alpha.pm.userId])).length;
    const res = await expectStatus(await h.get(`/properties/${w.alpha.p2}/units`, w.alpha.pm.accessToken), 404);
    expect(res.error.code).toBe('NOT_FOUND');
    const after = (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [w.alpha.pm.userId])).length;
    expect(after).toBeGreaterThan(before);
  });

  it('BR-ACC-01: another tenant asking for this property gets 404 and an access.denied row', async () => {
    const before = (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [w.beta.admin.userId]))
      .length;
    const res = await expectStatus(await h.get(`/properties/${p1()}/units`, w.beta.admin.accessToken), 404);
    expect(res.error.code).toBe('NOT_FOUND');
    const after = (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [w.beta.admin.userId])).length;
    expect(after).toBeGreaterThan(before);
  });

  it('BR-ACC-02: a consumer gets no registry endpoints (403 FORBIDDEN)', async () => {
    const res = await expectStatus(await h.get(`/properties/${p1()}/units`, w.alpha.consumer.accessToken), 403);
    expect(res.error.code).toBe('FORBIDDEN');
  });

  it('ORG-04: a disabled module answers 403 MODULE_DISABLED (the clubhouse has no structure module)', async () => {
    const res = await expectStatus(await h.get(`/properties/${w.alpha.p2}/units`, tok()), 403);
    expect(res.error.code).toBe('MODULE_DISABLED');
  });
});

describe('PRK-01 / PRK-02 / PRK-03 / PRK-05 / BR-PRK-01 spaces and manual allotment', () => {
  let pid = '';
  let flatId = '';
  let spaceId = '';

  beforeAll(async () => {
    pid = await createProperty(h, tok(), 'Parking Basics');
    await setupLevels(pid, tok());
    const tower = await node(pid, tok(), { name: 'M' });
    const flatType = await unitType(pid, tok(), 'Flat M', 'flat');
    const parkType = await unitType(pid, tok(), 'Parking M', 'parking');
    await generateFlats(pid, tok(), tower.id, flatType.id, 'B1..1', 2);
    const gen = await generateSpaces(pid, tok(), {
      towerNodeIds: [tower.id],
      levels: 'B1..B1',
      unitTypeId: parkType.id,
      pattern: 'P{tower}-{floor}{nn}',
      positionsPerLevel: 2,
    });
    expect(gen.created).toBe(2);
    spaceId = (await expectStatus(await h.get(`/properties/${pid}/parking/spaces`, tok()), 200)).items[0].unitId;
    flatId = (await expectStatus(await h.get(`/properties/${pid}/units`, tok()), 200)).items.find(
      (u: { code: string }) => u.code === 'M-101',
    ).id;
  });

  it('PRK-01 / PRK-02: spaces are parking units that serve their tower', async () => {
    const spaces = await expectStatus(await h.get(`/properties/${pid}/parking/spaces`, tok()), 200);
    expect(spaces.items).toHaveLength(2);
    expect(spaces.items[0]).toMatchObject({ status: 'assignable' });
    expect(spaces.items[0].servingTowerIds).toHaveLength(1);
  });

  it('PRK-03: lock with a reason, then unlock', async () => {
    const sp = (await expectStatus(await h.get(`/properties/${pid}/parking/spaces`, tok()), 200)).items[0];
    const locked = await expectStatus(
      await h.patch(`/properties/${pid}/parking/spaces/${sp.unitId}`, tok(), {
        lock: { reason: 'visitor' },
        version: sp.version,
      }),
      200,
    );
    expect(locked).toMatchObject({ status: 'locked', lockReason: 'visitor' });
    const unlocked = await expectStatus(
      await h.patch(`/properties/${pid}/parking/spaces/${sp.unitId}`, tok(), { unlock: true, version: locked.version }),
      200,
    );
    expect(unlocked.status).toBe('assignable');
  });

  it('PRK-05 / BR-PRK-01: manual allotment, then a second allotment of the same space is 409 CONFLICT', async () => {
    const ok = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments`, tok(), {
        spaceUnitId: spaceId,
        unitId: flatId,
        reason: 'Initial',
      }),
      201,
    );
    expect(ok).toMatchObject({ source: 'manual', releasedAt: null });
    const again = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments`, tok(), { spaceUnitId: spaceId, unitId: flatId }),
      409,
    );
    expect(again.error.code).toBe('SPACE_ALREADY_ALLOTTED');
  });

  it('@concurrency BR-PRK-01: two parallel allotments of one space: exactly one succeeds', async () => {
    const other = await createProperty(h, tok(), 'Double Allot');
    await setupLevels(other, tok());
    const tower = await node(other, tok(), { name: 'D' });
    const flatType = await unitType(other, tok(), 'Flat D', 'flat');
    const parkType = await unitType(other, tok(), 'Parking D', 'parking');
    await generateFlats(other, tok(), tower.id, flatType.id, 'B1..1', 2);
    await generateSpaces(other, tok(), {
      towerNodeIds: [tower.id],
      levels: 'B1..B1',
      unitTypeId: parkType.id,
      pattern: 'P{tower}-{floor}{nn}',
      positionsPerLevel: 1,
    });
    const space = (await expectStatus(await h.get(`/properties/${other}/parking/spaces`, tok()), 200)).items[0];
    const flats = (await expectStatus(await h.get(`/properties/${other}/units`, tok()), 200)).items;
    const results = await Promise.all([
      h.post(`/properties/${other}/parking/allotments`, tok(), { spaceUnitId: space.unitId, unitId: flats[0].id }),
      h.post(`/properties/${other}/parking/allotments`, tok(), { spaceUnitId: space.unitId, unitId: flats[1].id }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });
});

describe('PRK-08 release, transfer and swap', () => {
  it('PRK-08: release needs a reason; a transfer moves the space to another flat in one step', async () => {
    const pid = await createProperty(h, tok(), 'Transfer Prop');
    await setupLevels(pid, tok());
    const tower = await node(pid, tok(), { name: 'T' });
    const flatType = await unitType(pid, tok(), 'Flat T', 'flat');
    const parkType = await unitType(pid, tok(), 'Parking T', 'parking');
    await generateFlats(pid, tok(), tower.id, flatType.id, 'B1..1', 2);
    await generateSpaces(pid, tok(), {
      towerNodeIds: [tower.id],
      levels: 'B1..B1',
      unitTypeId: parkType.id,
      pattern: 'P{tower}-{floor}{nn}',
      positionsPerLevel: 1,
    });
    const space = (await expectStatus(await h.get(`/properties/${pid}/parking/spaces`, tok()), 200)).items[0];
    const flats = (await expectStatus(await h.get(`/properties/${pid}/units`, tok()), 200)).items;
    const allot = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments`, tok(), { spaceUnitId: space.unitId, unitId: flats[0].id }),
      201,
    );
    const noReason = await h.post(`/properties/${pid}/parking/allotments/${allot.id}/release`, tok(), { reason: '' });
    expect(noReason.status).toBe(400);
    const moved = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments/${allot.id}/release`, tok(), {
        reason: 'Resale transfer',
        transferToUnitId: flats[1].id,
      }),
      200,
    );
    expect(moved).toMatchObject({ source: 'transfer', unitId: flats[1].id, releasedAt: null });
    const history = await expectStatus(
      await h.get(`/properties/${pid}/parking/allotments`, tok(), { activeOnly: 'false' }),
      200,
    );
    expect(history.items.find((x: { id: string }) => x.id === allot.id).releaseReason).toBe('Resale transfer');
  });

  it('PRK-08: swap exchanges two active flats with a reason', async () => {
    const pid = await createProperty(h, tok(), 'Swap Prop');
    await setupLevels(pid, tok());
    const tower = await node(pid, tok(), { name: 'S' });
    const flatType = await unitType(pid, tok(), 'Flat S', 'flat');
    const parkType = await unitType(pid, tok(), 'Parking S', 'parking');
    await generateFlats(pid, tok(), tower.id, flatType.id, 'B1..1', 2);
    await generateSpaces(pid, tok(), {
      towerNodeIds: [tower.id],
      levels: 'B1..B1',
      unitTypeId: parkType.id,
      pattern: 'P{tower}-{floor}{nn}',
      positionsPerLevel: 2,
    });
    const spaces = (await expectStatus(await h.get(`/properties/${pid}/parking/spaces`, tok()), 200)).items;
    const flats = (await expectStatus(await h.get(`/properties/${pid}/units`, tok()), 200)).items;
    const a = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments`, tok(), {
        spaceUnitId: spaces[0].unitId,
        unitId: flats[0].id,
      }),
      201,
    );
    const b = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments`, tok(), {
        spaceUnitId: spaces[1].unitId,
        unitId: flats[1].id,
      }),
      201,
    );
    const swapped = await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments/swap`, tok(), {
        firstAllotmentId: a.id,
        secondAllotmentId: b.id,
        reason: 'Owners agreed',
      }),
      200,
    );
    expect(swapped.items.map((x: { unitId: string }) => x.unitId).sort()).toEqual([flats[0].id, flats[1].id].sort());
    expect(swapped.items.every((x: { source: string }) => x.source === 'swap')).toBe(true);
  });
});

describe('PRK-06 imported allotment', () => {
  it('PRK-06 / BR-PRK-09: a dry run writes nothing; a load writes the valid rows and reports the rest by line', async () => {
    const pid = await createProperty(h, tok(), 'Import Allot');
    await setupLevels(pid, tok());
    const towerA = await node(pid, tok(), { name: 'IA' });
    const towerZ = await node(pid, tok(), { name: 'IZ' });
    const flatType = await unitType(pid, tok(), 'Flat I', 'flat');
    const parkType = await unitType(pid, tok(), 'Parking I', 'parking');
    await generateFlats(pid, tok(), towerA.id, flatType.id, 'B1..1', 1);
    await generateFlats(pid, tok(), towerZ.id, flatType.id, 'B1..1', 1);
    await generateSpaces(pid, tok(), {
      towerNodeIds: [towerA.id],
      levels: 'B1..B1',
      unitTypeId: parkType.id,
      pattern: 'PA-{floor}{nn}',
      positionsPerLevel: 1,
    });
    const csv = ['spaceCode,flatCode', 'PA-B101,IA-101', 'PA-B101,IZ-101'].join('\r\n');
    const dry = await expectStatus(
      await csvPost(`/properties/${pid}/parking/allotments/import?dryRun=true`, tok(), csv),
      200,
    );
    expect(dry).toMatchObject({ dryRun: true, valid: 1, created: 0 });
    const none = await expectStatus(await h.get(`/properties/${pid}/parking/allotments`, tok()), 200);
    expect(none.items).toHaveLength(0);
    const loaded = await expectStatus(await csvPost(`/properties/${pid}/parking/allotments/import`, tok(), csv), 200);
    expect(loaded.created).toBe(1);
    expect(loaded.errors).toEqual([expect.objectContaining({ line: 3 })]);
  });
});

describe('PRK-07 system draw, E2E-10', () => {
  it('E2E-10: Tower A and Tower Z (floors B2..20, 4 flats per floor), basement spaces, 5 locked, entitlements, draw', async () => {
    const pid = await createProperty(h, tok(), 'E2E-10 High-rise');
    await setupLevels(pid, tok());
    const towerA = await node(pid, tok(), { name: 'A' });
    const towerZ = await node(pid, tok(), { name: 'Z' });
    const flatType = await unitType(pid, tok(), 'Flat', 'flat');
    const parkType = await unitType(pid, tok(), 'Parking', 'parking');

    for (const tower of [towerA, towerZ]) {
      const floors = await generateFlats(pid, tok(), tower.id, flatType.id, 'B2..20', 4);
      expect(floors.created).toEqual({ floors: 23, units: 84 });
    }
    // Tower A: 45 spaces per basement level (90). Tower Z deliberately short: 20 per level (40).
    await generateSpaces(pid, tok(), {
      towerNodeIds: [towerA.id],
      levels: 'B2..B1',
      unitTypeId: parkType.id,
      pattern: 'P{tower}-{floor}{nn}',
      positionsPerLevel: 45,
    });
    await generateSpaces(pid, tok(), {
      towerNodeIds: [towerZ.id],
      levels: 'B2..B1',
      unitTypeId: parkType.id,
      pattern: 'P{tower}-{floor}{nn}',
      positionsPerLevel: 20,
    });

    const spaces = (await expectStatus(await h.get(`/properties/${pid}/parking/spaces`, tok(), { limit: 200 }), 200))
      .items as Array<{ unitId: string; code: string; version: number }>;
    expect(spaces).toHaveLength(130);
    const towerASpaces = spaces.filter((s) => s.code.startsWith('PA-'));
    for (const s of towerASpaces.slice(0, 5)) {
      await expectStatus(
        await h.patch(`/properties/${pid}/parking/spaces/${s.unitId}`, tok(), {
          lock: { reason: 'reserved' },
          version: s.version,
        }),
        200,
      );
    }
    await expectStatus(
      await h.put(`/properties/${pid}/parking/entitlements`, tok(), {
        entitlements: [
          { scope: 'unit_type', scopeId: flatType.id, spaces: 1, requiresAccessible: false, requiresEv: false },
        ],
      }),
      200,
    );

    const previewOne = await expectStatus(
      await h.post(`/properties/${pid}/parking/draws`, tok(), { towerIds: [towerA.id, towerZ.id], seed: 424242 }),
      201,
    );
    const previewTwo = await expectStatus(
      await h.post(`/properties/${pid}/parking/draws`, tok(), { towerIds: [towerA.id, towerZ.id], seed: 424242 }),
      201,
    );
    // Same seed, same snapshot and rules: the same result (BR-PRK-06).
    expect(previewOne.result.allotments).toEqual(previewTwo.result.allotments);
    expect(previewOne.result.canConfirm).toBe(false);
    expect(previewOne.result.towers.find((t: { towerId: string }) => t.towerId === towerZ.id).shortfall).toBe(44);

    // Tower Z shortfall blocks confirmation (BR-PRK-05).
    const blocked = await h.post(`/properties/${pid}/parking/draws/${previewOne.id}/confirm`, tok(), {});
    expect(blocked.status).toBe(422);

    // Staff exclude the flats that cannot be matched; the draw then confirms.
    const excluded = previewOne.result.unmatchedFlats.map((u: { unitId: string }) => u.unitId);
    const confirmed = await expectStatus(
      await h.post(`/properties/${pid}/parking/draws/${previewOne.id}/confirm`, tok(), { excludedUnitIds: excluded }),
      200,
    );
    expect(confirmed.status).toBe('confirmed');

    const flats = (await expectStatus(await h.get(`/properties/${pid}/units`, tok(), { limit: 200 }), 200))
      .items as Array<{ id: string; code: string }>;
    const flatCode = new Map(flats.map((f) => [f.id, f.code]));
    const spaceCode = new Map(spaces.map((s) => [s.unitId, s.code]));
    const drawn = (await expectStatus(await h.get(`/properties/${pid}/parking/allotments`, tok(), { limit: 200 }), 200))
      .items as Array<{ unitId: string; spaceUnitId: string; source: string }>;
    expect(drawn.every((a) => a.source === 'draw')).toBe(true);
    expect(drawn).toHaveLength(84 + 40);
    // Tower A flats only get Tower A spaces.
    for (const a of drawn) {
      if (flatCode.get(a.unitId)?.startsWith('A-')) expect(spaceCode.get(a.spaceUnitId)).toMatch(/^PA-/);
      else expect(spaceCode.get(a.spaceUnitId)).toMatch(/^PZ-/);
    }
    // Locked spaces stay untouched.
    const locked = (
      await expectStatus(await h.get(`/properties/${pid}/parking/spaces`, tok(), { status: 'locked', limit: 200 }), 200)
    ).items;
    expect(locked).toHaveLength(5);
    expect(locked.every((s: { lockReason: string }) => s.lockReason === 'reserved')).toBe(true);
    // A confirmed draw is immutable: a second confirm is refused.
    const again = await h.post(`/properties/${pid}/parking/draws/${previewOne.id}/confirm`, tok(), {
      excludedUnitIds: excluded,
    });
    expect(again.status).toBe(409);
  });
});

describe('Outbox and audit for the registry writes', () => {
  it('ADM-01: every write leaves an audit row and the unit.created event is in the outbox', async () => {
    const created = await expectStatus(
      await h.post(`/properties/${p1()}/units`, tok(), {
        code: 'AUD-1',
        unitTypeId: (await unitType(p1(), tok(), 'Flat Audit', 'flat')).id,
        structureNodeId: null,
      }),
      201,
    );
    const audit = await auditRows(h, `action = 'property-registry.unit.created' AND entity_id = $1`, [created.id]);
    expect(audit).toHaveLength(1);
    const events = await h.db.superPool.query(
      `SELECT type FROM property_registry.outbox_event WHERE aggregate_id = $1`,
      [created.id],
    );
    expect(events.rows.map((r: { type: string }) => r.type)).toEqual(['property-registry.unit.created.v1']);
  });
});

describe('PRK-10 feature flag prk.bulk_generation and the published registry queries', () => {
  it('PRK-10: with the flag off for a tenant, space generation answers 404 FEATURE_DISABLED', async () => {
    const pid = await createProperty(h, tok(), 'Flag Prop');
    await setupLevels(pid, tok());
    const parkType = await unitType(pid, tok(), 'Parking Flag', 'parking');
    const override = h.ids.next();
    await h.db.superPool.query(
      `INSERT INTO tenancy.feature_flag (id, tenant_id, key, enabled) VALUES ($1, $2, 'prk.bulk_generation', false)`,
      [override, w.alpha.tenantId],
    );
    try {
      const res = await expectStatus(
        await h.post(`/properties/${pid}/parking/spaces/generate`, tok(), {
          mode: 'preview',
          towerNodeIds: [h.ids.next()],
          levels: 'B1..B1',
          unitTypeId: parkType.id,
          pattern: 'P-{floor}{nn}',
          positionsPerLevel: 1,
        }),
        404,
      );
      expect(res.error.code).toBe('FEATURE_DISABLED');
    } finally {
      await h.db.superPool.query(`DELETE FROM tenancy.feature_flag WHERE id = $1`, [override]);
    }
  });

  it('I2 published queries: unit facts, ancestry, active allotments at a time, usage count and existence', async () => {
    const pid = await createProperty(h, tok(), 'Published Prop');
    await setupLevels(pid, tok());
    const tower = await node(pid, tok(), { name: 'Q' });
    const floor = await node(pid, tok(), { name: '4', parentId: tower.id, floorLabel: '4' });
    await node(pid, tok(), { name: 'B1', parentId: tower.id, floorLabel: 'B1' });
    const flatType = await unitType(pid, tok(), 'Flat Q', 'flat');
    const parkType = await unitType(pid, tok(), 'Parking Q', 'parking');
    const flat = await expectStatus(
      await h.post(`/properties/${pid}/units`, tok(), {
        code: 'Q-401',
        unitTypeId: flatType.id,
        structureNodeId: floor.id,
        area: '900',
        areaUom: 'sqm',
      }),
      201,
    );
    await generateSpaces(pid, tok(), {
      towerNodeIds: [tower.id],
      levels: 'B1..B1',
      unitTypeId: parkType.id,
      pattern: 'PQ-{floor}{nn}',
      positionsPerLevel: 1,
    });
    const space = (await expectStatus(await h.get(`/properties/${pid}/parking/spaces`, tok()), 200)).items[0];
    await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments`, tok(), { spaceUnitId: space.unitId, unitId: flat.id }),
      201,
    );

    const q = h.built.services.registryQueries;
    const tenantId = w.alpha.tenantId;
    const facts = await q.getUnitFacts(tenantId, pid, null);
    const f = facts.find((x) => x.id === flat.id);
    expect(f).toMatchObject({
      code: 'Q-401',
      unitTypeName: 'Flat Q',
      area: '900.00',
      areaUom: 'sqm',
      status: 'vacant',
    });
    expect(f?.ancestry).toEqual([tower.id, floor.id]);
    const one = await q.getUnitFacts(tenantId, pid, [flat.id]);
    expect(one).toHaveLength(1);

    const ancestry = await q.getStructureAncestry(tenantId, pid, [floor.id, h.ids.next()]);
    expect(ancestry).toEqual({ [floor.id]: [tower.id, floor.id] });

    const now = await q.getParkingAllotments(tenantId, pid, new Date(), null);
    expect(now).toHaveLength(1);
    expect(now[0]).toMatchObject({ spaceUnitId: space.unitId, unitId: flat.id, spaceCode: expect.any(String) });
    expect(await q.getParkingAllotments(tenantId, pid, new Date('2000-01-01T00:00:00Z'), null)).toEqual([]);
    expect(await q.getParkingAllotments(tenantId, pid, new Date(), [h.ids.next()])).toEqual([]);

    expect(await q.countUnits(tenantId)).toBeGreaterThanOrEqual(2);
    const unknown = h.ids.next();
    expect(await q.unitsExist(tenantId, pid, [flat.id, unknown])).toEqual([flat.id]);
  });
});

describe('R3 / BR-PRK-08: the published unit facts say which units are parking spaces (additive isParkingSpace)', () => {
  it('R3: a parking space is isParkingSpace true, a flat false; another tenant sees none of the property units', async () => {
    const pid = await createProperty(h, tok(), `R3 Facts ${h.ids.next().slice(-6)}`);
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'R3', floors: 'B1..1', positions: 1, spaces: 2 }]);
    const spaceId = Object.values(fx.spaces)[0]!;
    const flatId = Object.values(fx.flats)[0]!;
    const q = h.built.services.registryQueries;
    const facts = await q.getUnitFacts(w.alpha.tenantId, pid, [spaceId, flatId]);
    const space = facts.find((f) => f.id === spaceId);
    const flat = facts.find((f) => f.id === flatId);
    expect(space?.isParkingSpace, 'a parking space is never invoiced on its own (BR-PRK-08)').toBe(true);
    expect(flat?.isParkingSpace).toBe(false);
    const every = await q.getUnitFacts(w.alpha.tenantId, pid, null);
    expect(
      every
        .filter((f) => f.isParkingSpace)
        .map((f) => f.id)
        .sort(),
    ).toEqual(Object.values(fx.spaces).sort());
    // Isolation: another tenant reads none of this property's units, parking or not.
    expect(await q.getUnitFacts(w.beta.tenantId, pid, [spaceId, flatId])).toEqual([]);
  });
});
