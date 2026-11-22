import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { allItems, csvPost, expectStatus, node, parkingFixture, setLevels, unitType } from './support/registry';
import { auditRows, buildWorld, createProperty, type World } from './support/world';

/**
 * I2 structure and units through the API: the rules of PRP-01..14 that the existing suite proves only in the domain
 * or only on the happy path (physical order, depth, basement rule, roll-up, parent unit, unit types, filters).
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

const tok = () => w.alpha.admin.accessToken;
let n = 0;
const newProperty = (name: string) => createProperty(h, tok(), `${name} ${++n}`);
const nodesOf = (pid: string, query: Record<string, string | number | undefined> = {}) =>
  h.get(`/properties/${pid}/structure-nodes`, tok(), query).then((r) => expectStatus(r, 200).then((b) => b.items));
const createUnit = (pid: string, body: object) => h.post(`/properties/${pid}/units`, tok(), body);

describe('PRP-01 / PRP-09 hierarchy levels and depth', () => {
  it('PRP-01: Given level definitions, When they skip a number or are blank, Then 400 VALIDATION_FAILED (not a server error)', async () => {
    const pid = await newProperty('Levels');
    const gap = await h.put(`/properties/${pid}/structure-levels`, tok(), {
      levels: [
        { level: 1, name: 'Phase' },
        { level: 3, name: 'Floor' },
      ],
    });
    expect(gap.status, JSON.stringify(gap.body)).toBe(400);
    expect(gap.body.error.code).toBe('VALIDATION_FAILED');
    const blank = await h.put(`/properties/${pid}/structure-levels`, tok(), { levels: [{ level: 1, name: '   ' }] });
    expect(blank.status, JSON.stringify(blank.body)).toBe(400);
    const twice = await h.put(`/properties/${pid}/structure-levels`, tok(), {
      levels: [
        { level: 1, name: 'A' },
        { level: 1, name: 'B' },
      ],
    });
    expect(twice.status, JSON.stringify(twice.body)).toBe(400);
    expect((await expectStatus(await h.get(`/properties/${pid}/structure-levels`, tok()), 200)).levels).toEqual([]);
  });

  it('PRP-01: Given nodes on a level, When the level is removed, Then it is refused; a node needs a named level; names are editable', async () => {
    const pid = await newProperty('LevelsInUse');
    await setLevels(h, pid, tok(), ['Phase', 'Tower']);
    const phase = await node(h, pid, tok(), { name: 'Phase 1' });
    await node(h, pid, tok(), { name: 'Tower A', parentId: phase.id });
    const removeLevel2 = await h.put(`/properties/${pid}/structure-levels`, tok(), {
      levels: [{ level: 1, name: 'Phase' }],
    });
    expect(removeLevel2.status, JSON.stringify(removeLevel2.body)).toBe(400);
    expect(removeLevel2.body.error.code).toBe('VALIDATION_FAILED');
    // A third-level node has no named level yet.
    const tower = (await nodesOf(pid, { level: 2 }))[0];
    const noLevel = await h.post(`/properties/${pid}/structure-nodes`, tok(), { name: 'Floor 1', parentId: tower.id });
    expect(noLevel.status, JSON.stringify(noLevel.body)).toBe(400);
    expect(noLevel.body.error.details[0].field).toBe('parentId');
    // Rename a level that holds nodes: allowed; the nodes stay.
    await expectStatus(
      await h.put(`/properties/${pid}/structure-levels`, tok(), {
        levels: [
          { level: 1, name: 'Cluster' },
          { level: 2, name: 'Block' },
        ],
      }),
      200,
    );
    expect(await nodesOf(pid, { level: 2 })).toHaveLength(1);
    const renamed = await expectStatus(
      await h.patch(`/properties/${pid}/structure-nodes/${phase.id}`, tok(), {
        name: 'Cluster 1',
        version: phase.version,
      }),
      200,
    );
    expect(renamed).toMatchObject({ name: 'Cluster 1', version: phase.version + 1 });
  });

  it('PRP-09: Given six named levels, When a chain of six nodes is built, Then the seventh depth is refused', async () => {
    const pid = await newProperty('Depth');
    await setLevels(h, pid, tok(), ['L1', 'L2', 'L3', 'L4', 'L5', 'L6']);
    let parent: string | null = null;
    let last = null;
    for (let level = 1; level <= 6; level++) {
      last = await node(h, pid, tok(), { name: `N${level}`, ...(parent ? { parentId: parent } : {}) });
      expect(last.level).toBe(level);
      parent = last.id;
    }
    const seventh = await h.post(`/properties/${pid}/structure-nodes`, tok(), { name: 'N7', parentId: parent });
    expect(seventh.status, JSON.stringify(seventh.body)).toBe(400);
    expect(seventh.body.error.code).toBe('VALIDATION_FAILED');
    // A property can also use fewer levels (0 levels: no nodes can be created, units sit on the property).
    const flat = await newProperty('Depth0');
    const noLevels = await h.post(`/properties/${flat}/structure-nodes`, tok(), { name: 'Tower' });
    expect(noLevels.status).toBe(400);
  });

  it('PRP-09: Given one level, When thirty nodes are created on it, Then they all list (no cap per level)', async () => {
    const pid = await newProperty('Unlimited');
    await setLevels(h, pid, tok(), ['Tower']);
    for (let i = 1; i <= 30; i++) await node(h, pid, tok(), { name: `Tower ${String(i).padStart(2, '0')}` });
    const listed = await nodesOf(pid, { level: 1 });
    expect(listed).toHaveLength(30);
    expect(new Set(listed.map((x: { id: string }) => x.id)).size).toBe(30);
  });
});

describe('PRP-10 floors list in physical order B8 .. G .. 60', () => {
  it('PRP-10: Given floors created in scrambled order, When listed under their tower, Then the order is B8, B1, G, 1, 8, 12, 60', async () => {
    const pid = await newProperty('Physical');
    await setLevels(h, pid, tok());
    const tower = await node(h, pid, tok(), { name: 'Tower P' });
    for (const label of ['60', 'G', '8', 'B1', '12', 'B8', '1']) {
      const f = await node(h, pid, tok(), { name: `Floor ${label}`, parentId: tower.id, floorLabel: label });
      expect(f.displayLabel).toBe(label);
    }
    const items = await nodesOf(pid, { parentId: tower.id });
    expect(items.map((x: { displayLabel: string }) => x.displayLabel)).toEqual(['B8', 'B1', 'G', '1', '8', '12', '60']);
    expect(items.map((x: { sortIndex: number }) => x.sortIndex)).toEqual([-8, -1, 0, 1, 8, 12, 60]);
    const bad = await h.post(`/properties/${pid}/structure-nodes`, tok(), {
      name: 'Bad',
      parentId: tower.id,
      floorLabel: 'B0',
    });
    expect(bad.status).toBe(400);
  });

  it('PRP-10: Given a bulk generation B8..60, When applied, Then 69 floors list in physical order with their sort indexes and kinds', async () => {
    const pid = await newProperty('Physical Gen');
    await setLevels(h, pid, tok());
    const tower = await node(h, pid, tok(), { name: 'Tower W' });
    const res = await expectStatus(
      await h.post(`/properties/${pid}/structure-nodes/generate`, tok(), {
        mode: 'apply',
        towerNodeId: tower.id,
        floors: 'B8..60',
      }),
      200,
    );
    expect(res.created).toEqual({ floors: 69, units: 0 });
    const items = await nodesOf(pid, { parentId: tower.id });
    const expected = [
      ...Array.from({ length: 8 }, (_, i) => `B${8 - i}`),
      'G',
      ...Array.from({ length: 60 }, (_, i) => `${i + 1}`),
    ];
    expect(items.map((x: { displayLabel: string }) => x.displayLabel)).toEqual(expected);
    expect(items.map((x: { sortIndex: number }) => x.sortIndex)).toEqual(Array.from({ length: 69 }, (_, i) => i - 8));
    const kinds = new Set(
      items.filter((x: { sortIndex: number }) => x.sortIndex < 0).map((x: { kind: string }) => x.kind),
    );
    expect([...kinds]).toEqual(['basement']);
  });
});

describe('PRP-11 node kinds drive defaults: no flats on a basement', () => {
  it('PRP-11: Given a basement node, When a flat is created or moved onto it, Then 400 on structureNodeId; every node kind is accepted', async () => {
    const pid = await newProperty('Kinds');
    await setLevels(h, pid, tok());
    const flatType = await unitType(h, pid, tok(), 'Flat', 'flat');
    const tower = await node(h, pid, tok(), { name: 'Tower K' });
    const basement = await node(h, pid, tok(), { name: 'B2', parentId: tower.id, floorLabel: 'B2' });
    const floor = await node(h, pid, tok(), { name: '3', parentId: tower.id, floorLabel: '3' });
    expect(basement.kind).toBe('basement');
    expect(floor.kind).toBe('residential_floor');
    const refused = await createUnit(pid, { code: 'K-B201', unitTypeId: flatType.id, structureNodeId: basement.id });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(refused.body.error.details[0].field).toBe('structureNodeId');
    const ok = await expectStatus(
      await createUnit(pid, { code: 'K-301', unitTypeId: flatType.id, structureNodeId: floor.id }),
      201,
    );
    const moved = await h.patch(`/properties/${pid}/units/${ok.id}`, tok(), {
      structureNodeId: basement.id,
      version: ok.version,
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(400);
    expect(moved.body.error.details[0].field).toBe('structureNodeId');
    for (const kind of [
      'basement',
      'podium',
      'residential_floor',
      'amenity_floor',
      'refuge_floor',
      'terrace',
      'other',
    ]) {
      const k = await node(h, pid, tok(), { name: `Kind ${kind}`, parentId: tower.id, kind });
      expect(k.kind).toBe(kind);
    }
    expect(
      (await h.post(`/properties/${pid}/structure-nodes`, tok(), { name: 'X', parentId: tower.id, kind: 'garage' }))
        .status,
    ).toBe(400);
    // Default kinds: podium/amenity/terrace/other nodes may hold flats; only a basement is parking-only.
    const podium = (await nodesOf(pid, { parentId: tower.id })).find((x: { name: string }) => x.name === 'Kind podium');
    await expectStatus(
      await createUnit(pid, { code: 'K-POD', unitTypeId: flatType.id, structureNodeId: podium.id }),
      201,
    );
  });

  it('PRP-11: Given a floor that already holds flats, When it is re-kinded as a basement, Then the change is refused (the rule cannot be bypassed)', async () => {
    const pid = await newProperty('Rekind');
    await setLevels(h, pid, tok());
    const flatType = await unitType(h, pid, tok(), 'Flat', 'flat');
    const tower = await node(h, pid, tok(), { name: 'Tower R' });
    const floor = await node(h, pid, tok(), { name: '2', parentId: tower.id, floorLabel: '2' });
    await expectStatus(
      await createUnit(pid, { code: 'R-201', unitTypeId: flatType.id, structureNodeId: floor.id }),
      201,
    );
    const res = await h.patch(`/properties/${pid}/structure-nodes/${floor.id}`, tok(), {
      kind: 'basement',
      version: floor.version,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
    expect(res.body.error.details[0].field).toBe('kind');
    // The tower above it (kind other, flats below) is refused too; an empty floor may become a basement.
    const towerRes = await h.patch(`/properties/${pid}/structure-nodes/${tower.id}`, tok(), {
      kind: 'basement',
      version: tower.version,
    });
    expect(towerRes.status).toBe(400);
    const empty = await node(h, pid, tok(), { name: '9', parentId: tower.id, floorLabel: '9' });
    await expectStatus(
      await h.patch(`/properties/${pid}/structure-nodes/${empty.id}`, tok(), {
        kind: 'basement',
        version: empty.version,
      }),
      200,
    );
  });
});

describe('PRP-12 bulk generation with skip lists and preview', () => {
  it('PRP-12: Given skip lists, When previewed and applied, Then skipped floors and positions are absent and the preview equals what is created', async () => {
    const pid = await newProperty('Skips');
    await setLevels(h, pid, tok());
    const type = await unitType(h, pid, tok(), 'Flat', 'flat');
    const tower = await node(h, pid, tok(), { name: 'A' });
    const body = {
      towerNodeId: tower.id,
      floors: '1..4',
      skipFloors: ['3'],
      units: { unitTypeId: type.id, pattern: '{tower}-{floor:02}{nn}', positionsPerFloor: 3, skipPositions: [2] },
    };
    const preview = await expectStatus(
      await h.post(`/properties/${pid}/structure-nodes/generate`, tok(), { mode: 'preview', ...body }),
      200,
    );
    const codes = preview.codes.map((c: { code: string }) => c.code);
    expect(codes).toEqual(['A-0101', 'A-0103', 'A-0201', 'A-0203', 'A-0401', 'A-0403']);
    expect(preview.floorsToCreate).toEqual(['1', '2', '4']);
    expect(await nodesOf(pid, { parentId: tower.id })).toHaveLength(0);
    const applied = await expectStatus(
      await h.post(`/properties/${pid}/structure-nodes/generate`, tok(), { mode: 'apply', ...body }),
      200,
    );
    expect(applied.created).toEqual({ floors: 3, units: 6 });
    const units = await allItems(h, `/properties/${pid}/units`, tok());
    expect(units.map((u) => u.code).sort()).toEqual([...codes].sort());
    // A pattern without a position token and an unknown token are validation errors.
    const noPos = await h.post(`/properties/${pid}/structure-nodes/generate`, tok(), {
      mode: 'preview',
      ...body,
      units: { ...body.units, pattern: 'FIXED' },
    });
    expect(noPos.status).toBe(400);
    const unknown = await h.post(`/properties/${pid}/structure-nodes/generate`, tok(), {
      mode: 'preview',
      ...body,
      units: { ...body.units, pattern: '{tower}-{bogus}{nn}' },
    });
    expect(unknown.status).toBe(400);
    // The audit log has one entry per generation.
    expect(
      await auditRows(h, `action = 'property-registry.structure.generated' AND property_id = $1`, [pid]),
    ).toHaveLength(1);
  });
});

describe('PRP-13 area rolls up to every ancestor', () => {
  it('PRP-13: Given three levels with areas, When a child changes, Then every ancestor shows the new sum in hundredths', async () => {
    const pid = await newProperty('Rollup');
    await setLevels(h, pid, tok(), ['Block', 'Wing', 'Floor']);
    const block = await node(h, pid, tok(), { name: 'Block', area: '10.00' });
    const wing = await node(h, pid, tok(), { name: 'Wing', parentId: block.id, area: '20.50' });
    const f1 = await node(h, pid, tok(), { name: 'F1', parentId: wing.id, floorLabel: '1', area: '300.25' });
    await node(h, pid, tok(), { name: 'F2', parentId: wing.id, floorLabel: '2', area: '400.10' });
    const rolled = async () => {
      const all = [
        ...(await nodesOf(pid, { level: 1 })),
        ...(await nodesOf(pid, { level: 2 })),
        ...(await nodesOf(pid, { level: 3 })),
      ];
      return Object.fromEntries(all.map((x: { name: string; rolledUpArea: string }) => [x.name, x.rolledUpArea]));
    };
    expect(await rolled()).toEqual({ Block: '730.85', Wing: '720.85', F1: '300.25', F2: '400.10' });
    await expectStatus(
      await h.patch(`/properties/${pid}/structure-nodes/${f1.id}`, tok(), { area: '0.75', version: f1.version }),
      200,
    );
    expect(await rolled()).toMatchObject({ Block: '431.35', Wing: '421.35', F1: '0.75' });
    // Clearing a child's area removes it from the sums; a node without any area rolls up to zero.
    const f1b = (await nodesOf(pid, { level: 3 })).find((x: { name: string }) => x.name === 'F1');
    await expectStatus(
      await h.patch(`/properties/${pid}/structure-nodes/${f1b.id}`, tok(), { area: null, version: f1b.version }),
      200,
    );
    expect(await rolled()).toMatchObject({ Block: '430.60', Wing: '420.60', F1: '0.00' });
    expect((await h.post(`/properties/${pid}/structure-nodes`, tok(), { name: 'Neg', area: '-5' })).status).toBe(400);
  });
});

describe('PRP-03 unit types per property', () => {
  it('PRP-03: Given unit types, When created, listed, renamed and re-kinded, Then they are per property and versioned', async () => {
    const pid = await newProperty('Types');
    const other = await newProperty('TypesOther');
    const t = await expectStatus(
      await h.post(`/properties/${pid}/unit-types`, tok(), { name: '2BHK', kind: 'flat' }),
      201,
    );
    expect(t).toMatchObject({ name: '2BHK', kind: 'flat', defaultFeePlanId: null, version: 1 });
    await unitType(h, other, tok(), '2BHK', 'flat'); // the same name in another property is fine
    const list = await expectStatus(await h.get(`/properties/${pid}/unit-types`, tok()), 200);
    expect(list.items.map((x: { name: string }) => x.name)).toEqual(['2BHK']);
    const renamed = await expectStatus(
      await h.patch(`/properties/${pid}/unit-types/${t.id}`, tok(), { name: '2 BHK', version: 1 }),
      200,
    );
    expect(renamed).toMatchObject({ name: '2 BHK', version: 2 });
    expect((await h.patch(`/properties/${pid}/unit-types/${t.id}`, tok(), { name: 'Stale', version: 1 })).status).toBe(
      409,
    );
    // A type with units cannot change kind.
    await expectStatus(await createUnit(pid, { code: 'T-1', unitTypeId: t.id, structureNodeId: null }), 201);
    const rekind = await h.patch(`/properties/${pid}/unit-types/${t.id}`, tok(), { kind: 'other', version: 2 });
    expect(rekind.status, JSON.stringify(rekind.body)).toBe(409);
    expect(rekind.body.error.code).toBe('INVALID_STATE');
    // A unit type of another property cannot be used.
    const foreign = await unitType(h, other, tok(), 'Foreign', 'flat');
    expect((await createUnit(pid, { code: 'T-2', unitTypeId: foreign.id, structureNodeId: null })).status).toBe(400);
  });

  it('PRP-03: Given a duplicate or blank name, When a unit type is created or renamed, Then 400 VALIDATION_FAILED', async () => {
    const pid = await newProperty('TypesBad');
    await unitType(h, pid, tok(), 'Studio', 'flat');
    const blank = await h.post(`/properties/${pid}/unit-types`, tok(), { name: '   ', kind: 'flat' });
    expect(blank.status, JSON.stringify(blank.body)).toBe(400);
    expect(blank.body.error.code).toBe('VALIDATION_FAILED');
    const dup = await h.post(`/properties/${pid}/unit-types`, tok(), { name: 'studio', kind: 'flat' });
    expect(dup.status, JSON.stringify(dup.body)).toBe(400);
    expect(dup.body.error.details[0].field).toBe('name');
    const other = await unitType(h, pid, tok(), 'Duplex', 'flat');
    const rename = await h.patch(`/properties/${pid}/unit-types/${other.id}`, tok(), { name: 'STUDIO', version: 1 });
    expect(rename.status, JSON.stringify(rename.body)).toBe(400);
    expect(rename.body.error.details[0].field).toBe('name');
  });
});

describe('PRP-02 / PRP-05 / PRP-06 / PRP-14 units: validation, filters and the parent unit', () => {
  it('PRP-02: Given custom attributes and bedrooms, When over the limits, Then 400; sqm and status values are kept', async () => {
    const pid = await newProperty('UnitFields');
    const type = await unitType(h, pid, tok(), 'Flat', 'flat');
    const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i]));
    const tooMany = await createUnit(pid, {
      code: 'U-1',
      unitTypeId: type.id,
      structureNodeId: null,
      customAttributes: eleven,
    });
    expect(tooMany.status).toBe(400);
    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, i]));
    const created = await expectStatus(
      await createUnit(pid, {
        code: 'U-2',
        unitTypeId: type.id,
        structureNodeId: null,
        customAttributes: ten,
        area: '95.5',
        areaUom: 'sqm',
        bedrooms: 2,
        status: 'blocked',
      }),
      201,
    );
    expect(created).toMatchObject({ area: '95.50', areaUom: 'sqm', bedrooms: 2, status: 'blocked' });
    expect(Object.keys(created.customAttributes)).toHaveLength(10);
    expect(
      (await createUnit(pid, { code: 'U-3', unitTypeId: type.id, structureNodeId: null, bedrooms: 11 })).status,
    ).toBe(400);
    expect(
      (await createUnit(pid, { code: 'U-4', unitTypeId: type.id, structureNodeId: null, status: 'sold' })).status,
    ).toBe(400);
    expect((await createUnit(pid, { code: '', unitTypeId: type.id, structureNodeId: null })).status).toBe(400);
  });

  it('PRP-05: Given an existing code, When a unit is renamed to it or imported with it in another case, Then it is refused or reported', async () => {
    const pid = await newProperty('Codes');
    await setLevels(h, pid, tok(), ['Tower']);
    const type = await unitType(h, pid, tok(), 'Flat', 'flat');
    await node(h, pid, tok(), { name: 'Tower' });
    await expectStatus(await createUnit(pid, { code: 'Code-A', unitTypeId: type.id, structureNodeId: null }), 201);
    const b = await expectStatus(
      await createUnit(pid, { code: 'Code-B', unitTypeId: type.id, structureNodeId: null }),
      201,
    );
    const rename = await h.patch(`/properties/${pid}/units/${b.id}`, tok(), { code: 'CODE-a', version: b.version });
    expect(rename.status, JSON.stringify(rename.body)).toBe(400);
    expect(rename.body.error.details[0].field).toBe('code');
    const csv = [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      'code-A,Flat,Tower,,,,',
      'Code-C,Flat,Tower,,,,',
    ].join('\r\n');
    const res = await expectStatus(await csvPost(h, `/properties/${pid}/units/import`, tok(), csv), 200);
    expect(res).toMatchObject({ created: 1 });
    expect(res.errors).toEqual([expect.objectContaining({ line: 2, field: 'code' })]);
  });

  it('PRP-06: Given units of several types, statuses and floors, When filtered, Then each filter and their combination narrows the list', async () => {
    const pid = await newProperty('Filters');
    await setLevels(h, pid, tok());
    const two = await unitType(h, pid, tok(), '2BHK', 'flat');
    const three = await unitType(h, pid, tok(), '3BHK', 'flat');
    const t1 = await node(h, pid, tok(), { name: 'T1' });
    const t2 = await node(h, pid, tok(), { name: 'T2' });
    const f1 = await node(h, pid, tok(), { name: '1', parentId: t1.id, floorLabel: '1' });
    const f2 = await node(h, pid, tok(), { name: '1', parentId: t2.id, floorLabel: '1' });
    const make = async (code: string, type: string, nodeId: string, status: string) =>
      expectStatus(await createUnit(pid, { code, unitTypeId: type, structureNodeId: nodeId, status }), 201);
    await make('F-101', two.id, f1.id, 'vacant');
    await make('F-102', three.id, f1.id, 'occupied');
    await make('F-201', two.id, f2.id, 'occupied');
    await make('F-202', three.id, f2.id, 'blocked');
    const codes = async (q: Record<string, string>) =>
      (await allItems(h, `/properties/${pid}/units`, tok(), q)).map((u) => u.code).sort();
    expect(await codes({ unitTypeId: two.id })).toEqual(['F-101', 'F-201']);
    expect(await codes({ status: 'occupied' })).toEqual(['F-102', 'F-201']);
    expect(await codes({ structureNodeId: t2.id })).toEqual(['F-201', 'F-202']);
    expect(await codes({ structureNodeId: f1.id })).toEqual(['F-101', 'F-102']);
    expect(await codes({ structureNodeId: t2.id, status: 'blocked' })).toEqual(['F-202']);
    expect(await codes({ code: 'f-2', unitTypeId: three.id })).toEqual(['F-202']);
    expect(await codes({ code: 'zzz' })).toEqual([]);
    expect((await h.get(`/properties/${pid}/units`, tok(), { status: 'sold' })).status).toBe(400);
    // Cursor pagination: two pages of two.
    const p1 = await expectStatus(await h.get(`/properties/${pid}/units`, tok(), { limit: 2 }), 200);
    expect(p1.items).toHaveLength(2);
    expect(p1.pageInfo.hasNextPage).toBe(true);
    const p2 = await expectStatus(
      await h.get(`/properties/${pid}/units`, tok(), { limit: 2, cursor: p1.pageInfo.nextCursor }),
      200,
    );
    expect(p2.items).toHaveLength(2);
    expect(p2.pageInfo.hasNextPage).toBe(false);
  });

  it('PRP-14: Given a parent unit, When a unit is its own parent or the link would form a loop, Then 400; the link is kept and cleared on PATCH', async () => {
    const pid = await newProperty('Parent');
    const type = await unitType(h, pid, tok(), 'Flat', 'flat');
    const a = await expectStatus(
      await createUnit(pid, { code: 'P-A', unitTypeId: type.id, structureNodeId: null }),
      201,
    );
    const b = await expectStatus(
      await createUnit(pid, { code: 'P-B', unitTypeId: type.id, structureNodeId: null, parentUnitId: a.id }),
      201,
    );
    expect((await expectStatus(await h.get(`/properties/${pid}/units/${b.id}`, tok()), 200)).parentUnitId).toBe(a.id);
    const self = await h.patch(`/properties/${pid}/units/${a.id}`, tok(), { parentUnitId: a.id, version: a.version });
    expect(self.status, JSON.stringify(self.body)).toBe(400);
    expect(self.body.error.details[0].field).toBe('parentUnitId');
    const loop = await h.patch(`/properties/${pid}/units/${a.id}`, tok(), { parentUnitId: b.id, version: a.version });
    expect(loop.status, JSON.stringify(loop.body)).toBe(400);
    expect(loop.body.error.details[0].field).toBe('parentUnitId');
    const cleared = await expectStatus(
      await h.patch(`/properties/${pid}/units/${b.id}`, tok(), { parentUnitId: null, version: b.version }),
      200,
    );
    expect(cleared.parentUnitId).toBeNull();
    // An unknown parent is a 400, not a 500.
    expect(
      (await createUnit(pid, { code: 'P-C', unitTypeId: type.id, structureNodeId: null, parentUnitId: h.ids.next() }))
        .status,
    ).toBe(400);
  });

  it('PRP-14: Given a parking space allotted to a flat, When the flat and the space are read, Then each names the other (the parking-to-flat link)', async () => {
    const pid = await newProperty('ParkLink');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'L', floors: 'B1..1', positions: 1, spaces: 1 }]);
    const flatId = fx.flats['L-G01']!;
    const spaceId = fx.spaces['PL-B101']!;
    await expectStatus(
      await h.post(`/properties/${pid}/parking/allotments`, tok(), { spaceUnitId: spaceId, unitId: flatId }),
      201,
    );
    const ofFlat = await allItems(h, `/properties/${pid}/parking/allotments`, tok(), { unitId: flatId });
    expect(ofFlat.map((x) => x.spaceUnitId)).toEqual([spaceId]);
    const q = h.built.services.registryQueries;
    const links = await q.getParkingAllotments(w.alpha.tenantId, pid, new Date(), [flatId]);
    expect(links).toEqual([expect.objectContaining({ spaceUnitId: spaceId, unitId: flatId, spaceCode: 'PL-B101' })]);
    // The parking space is itself a unit of this property and can name the flat as its parent unit.
    const spaceUnit = await expectStatus(await h.get(`/properties/${pid}/units/${spaceId}`, tok()), 200);
    const linked = await h.patch(`/properties/${pid}/units/${spaceId}`, tok(), {
      parentUnitId: flatId,
      version: spaceUnit.version,
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    expect(linked.body.parentUnitId).toBe(flatId);
  });
});

describe('PRP-07 unit detail', () => {
  it('PRP-07: Given a unit with no occupants yet, When read, Then occupants are empty and I4-I7 sections are empty arrays', async () => {
    const pid = await newProperty('Detail');
    const type = await unitType(h, pid, tok(), 'Flat', 'flat');
    const u = await expectStatus(
      await createUnit(pid, { code: 'DT-1', unitTypeId: type.id, structureNodeId: null }),
      201,
    );
    const detail = await expectStatus(await h.get(`/properties/${pid}/units/${u.id}`, tok()), 200);
    expect(detail).toMatchObject({ occupants: [], invoices: [], payments: [], bookings: [], communications: [] });
  });
});

describe('ORG-04 the structure module guards structure, unit and unit-type routes', () => {
  it('ORG-04: Given a property without the structure module, When structure or unit routes are called, Then 403 MODULE_DISABLED', async () => {
    const clubhouse = w.alpha.p2; // Clubhouse / Gym template: no structure module
    const probes: Array<['get' | 'put' | 'post', string, object?]> = [
      ['get', `/properties/${clubhouse}/structure-levels`],
      ['put', `/properties/${clubhouse}/structure-levels`, { levels: [] }],
      ['get', `/properties/${clubhouse}/structure-nodes`],
      ['post', `/properties/${clubhouse}/structure-nodes`, { name: 'X' }],
      ['get', `/properties/${clubhouse}/unit-types`],
      ['post', `/properties/${clubhouse}/unit-types`, { name: 'X', kind: 'flat' }],
      ['get', `/properties/${clubhouse}/units`],
      ['post', `/properties/${clubhouse}/units`, { code: 'X', unitTypeId: h.ids.next(), structureNodeId: null }],
    ];
    for (const [method, path, body] of probes) {
      const res = await h.req(method, path, { token: tok(), body: body ?? {} });
      expect(res.status, `${method} ${path} ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body.error.code, `${method} ${path}`).toBe('MODULE_DISABLED');
    }
    const csv = await csvPost(h, `/properties/${clubhouse}/units/import`, tok(), 'code,unitType\r\n');
    expect(csv.status).toBe(403);
    expect(csv.body.error.code).toBe('MODULE_DISABLED');
  });
});

describe('PRP-04 CSV import: row-level report for structure paths and codes', () => {
  it('PRP-04: Given a file with a repeated code, an unknown type, a bad status and a basement path, When imported, Then each is a separate line error and the valid rows load', async () => {
    const pid = await newProperty('ImportRows');
    await setLevels(h, pid, tok());
    await unitType(h, pid, tok(), 'Flat', 'flat');
    const tower = await node(h, pid, tok(), { name: 'Tower' });
    await node(h, pid, tok(), { name: 'B1', parentId: tower.id, floorLabel: 'B1' });
    await node(h, pid, tok(), { name: '1', parentId: tower.id, floorLabel: '1' });
    const header = 'code,unitType,structurePath,area,areaUom,bedrooms,status';
    const csv = [
      header,
      'I-1,Flat,Tower/1,900,sqft,2,vacant', // 2 valid
      'I-1,Flat,Tower/1,,,,', // 3 duplicate code
      'I-2,Shed,Tower/1,,,,', // 4 unknown type
      'I-3,Flat,Tower/1,,,,sold', // 5 bad status
      'I-4,Flat,Tower/B1,,,,', // 6 flat on a basement
      'I-5,Flat,Tower/1,900,,,', // 7 area without a unit of measure
      'I-6,Flat,Tower/1,,,,occupied', // 8 valid
    ].join('\r\n');
    const dry = await expectStatus(await csvPost(h, `/properties/${pid}/units/import?dryRun=true`, tok(), csv), 200);
    expect(dry).toMatchObject({ dryRun: true, total: 7, valid: 2, created: 0 });
    expect(dry.errors.map((e: { line: number }) => e.line)).toEqual([3, 4, 5, 6, 7]);
    const loaded = await expectStatus(await csvPost(h, `/properties/${pid}/units/import`, tok(), csv), 200);
    expect(loaded.created).toBe(2);
    expect((await allItems(h, `/properties/${pid}/units`, tok())).map((u) => u.code).sort()).toEqual(['I-1', 'I-6']);
  });
});
