import { runDraw, type DrawResult, type DrawRules, type DrawSnapshot } from '@propsquare/domain-property-registry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { allItems, expectStatus, node, parkingFixture, setLevels, type ParkingFixture } from './support/registry';
import { buildWorld, createProperty, type World } from './support/world';

/**
 * Architecture-review findings on the property registry (I2): draw and allotment correctness, concurrency, the
 * database-backed unit node check, and access to occupant data. Each test is named with its finding ID.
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

const spacesOf = (pid: string) => allItems(h, `/properties/${pid}/parking/spaces`, tok());
const patchSpace = async (pid: string, spaceId: string, body: object) => {
  const current = (await spacesOf(pid)).find((x) => x.unitId === spaceId);
  return expectStatus(
    await h.patch(`/properties/${pid}/parking/spaces/${spaceId}`, tok(), { ...body, version: current.version }),
    200,
  );
};
const entitle = (pid: string, rows: object[]) =>
  h.put(`/properties/${pid}/parking/entitlements`, tok(), { entitlements: rows }).then((r) => expectStatus(r, 200));
const preview = async (pid: string, body: object) =>
  expectStatus(await h.post(`/properties/${pid}/parking/draws`, tok(), body), 201);
const confirm = (pid: string, runId: string, body: object = {}) =>
  h.post(`/properties/${pid}/parking/draws/${runId}/confirm`, tok(), body);
const allot = (pid: string, spaceUnitId: string, unitId: string) =>
  h.post(`/properties/${pid}/parking/allotments`, tok(), { spaceUnitId, unitId, reason: 'Manual' });
const flatType = (fx: ParkingFixture) => fx.flatTypeId;
const perFlat = (fx: ParkingFixture, spaces = 1) => [
  { scope: 'unit_type', scopeId: flatType(fx), spaces: 0, requiresAccessible: false, requiresEv: false },
  ...Object.values(fx.flats).map((id) => ({
    scope: 'unit',
    scopeId: id,
    spaces,
    requiresAccessible: false,
    requiresEv: false,
  })),
];
const sortedSpaces = (fx: ParkingFixture) => Object.keys(fx.spaces).sort();
const unitOf = (fx: ParkingFixture, code: string) => fx.flats[code]!;
const spaceOf = (fx: ParkingFixture, code: string) => fx.spaces[code]!;

describe('B2 / BR-PRK-05 a draw counts the allotments flats already hold', () => {
  it('B2 / BR-PRK-05: draw subtracts existing allotments from required', async () => {
    const pid = await newProperty('B2 manual');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'B', floors: 'B1..1', positions: 2, spaces: 6 }]);
    await entitle(pid, perFlat(fx, 1));
    const g01 = unitOf(fx, 'B-G01');
    expect((await allot(pid, spaceOf(fx, sortedSpaces(fx)[0]!), g01)).status).toBe(201);
    const run = await preview(pid, { towerIds: [fx.towers.B], seed: 7 });
    const flatIds = (run.result.allotments as Array<{ unitId: string }>).map((a) => a.unitId);
    expect(flatIds).not.toContain(g01); // already satisfied: no second space
    expect(flatIds).toHaveLength(3);
    expect(run.result.unmatchedFlats).toEqual([]);
    expect(run.result.canConfirm).toBe(true);
  });

  it('B2 / BR-PRK-05: a second draw after confirmation names no unmatched flats (satisfied flats drop out)', async () => {
    const pid = await newProperty('B2 second');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'C', floors: 'B1..1', positions: 2, spaces: 6 }]);
    await entitle(pid, perFlat(fx, 1));
    const first = await preview(pid, { towerIds: [fx.towers.C], seed: 3 });
    expect((await confirm(pid, first.id)).status).toBe(200);
    const second = await preview(pid, { towerIds: [fx.towers.C], seed: 3 });
    expect(second.result.allotments).toEqual([]);
    expect(second.result.unmatchedFlats).toEqual([]);
    expect(second.result.towers[0].shortfall).toBe(0);
  });

  it('B2 / BR-PRK-05: Given a preview, When a space is allotted by hand before confirmation, Then 409 DRAW_STALE and nothing is written', async () => {
    const pid = await newProperty('B2 stale space');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'D', floors: 'B1..1', positions: 2, spaces: 6 }]);
    await entitle(pid, perFlat(fx, 1));
    const run = await preview(pid, { towerIds: [fx.towers.D], seed: 9 });
    expect((await allot(pid, spaceOf(fx, sortedSpaces(fx)[5]!), unitOf(fx, 'D-101'))).status).toBe(201);
    const res = await confirm(pid, run.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DRAW_STALE');
    const stored = await expectStatus(await h.get(`/properties/${pid}/parking/draws/${run.id}`, tok()), 200);
    expect(stored.status).toBe('previewed');
  });

  it('B2 / BR-PRK-05: Given a preview, When a flat entitlement changes before confirmation, Then 409 DRAW_STALE', async () => {
    const pid = await newProperty('B2 stale flat');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'E', floors: 'B1..1', positions: 2, spaces: 6 }]);
    await entitle(pid, perFlat(fx, 1));
    const run = await preview(pid, { towerIds: [fx.towers.E], seed: 9 });
    await entitle(pid, perFlat(fx, 2));
    const res = await confirm(pid, run.id);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DRAW_STALE');
  });
});

describe('M1 / BR-PRK-04 accessible, EV and tandem rules in the draw', () => {
  it('M1 / BR-PRK-04: a flat needing accessible and EV with one space takes one space that is both', async () => {
    const pid = await newProperty('M1 both');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'A', floors: 'B1..1', positions: 2, spaces: 2 }]);
    const [both, evOnly] = sortedSpaces(fx);
    await patchSpace(pid, spaceOf(fx, both!), { attributes: { accessible: true, ev: true } });
    await patchSpace(pid, spaceOf(fx, evOnly!), { attributes: { ev: true } });
    await entitle(pid, [
      { scope: 'unit_type', scopeId: flatType(fx), spaces: 0, requiresAccessible: false, requiresEv: false },
      { scope: 'unit', scopeId: unitOf(fx, 'A-G01'), spaces: 1, requiresAccessible: true, requiresEv: true },
    ]);
    const run = await preview(pid, { towerIds: [fx.towers.A], seed: 1 });
    const mine = (run.result.allotments as Array<{ unitId: string; spaceUnitId: string }>).filter(
      (a) => a.unitId === unitOf(fx, 'A-G01'),
    );
    expect(mine.map((a) => a.spaceUnitId)).toEqual([spaceOf(fx, both!)]);
    expect(run.result.canConfirm).toBe(true);
    expect(run.result.towers[0].shortfall).toBe(0);
  });

  it('M1 / BR-PRK-04: when no space meets an attribute need, the flat gets no space and the unmet attribute is named (blocks confirm)', async () => {
    const pid = await newProperty('M1 unmet');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'U', floors: 'B1..1', positions: 2, spaces: 2 }]);
    await entitle(pid, [
      { scope: 'unit_type', scopeId: flatType(fx), spaces: 0, requiresAccessible: false, requiresEv: false },
      { scope: 'unit', scopeId: unitOf(fx, 'U-G01'), spaces: 1, requiresAccessible: true, requiresEv: false },
    ]);
    const run = await preview(pid, { towerIds: [fx.towers.U], seed: 1 });
    expect(run.result.allotments).toEqual([]);
    const unmatched = run.result.unmatchedFlats as Array<{
      unitId: string;
      shortfall: number;
      unmetAttributes: string[];
    }>;
    expect(unmatched).toEqual([
      expect.objectContaining({ unitId: unitOf(fx, 'U-G01'), shortfall: 1, unmetAttributes: ['accessible'] }),
    ]);
    expect(run.result.canConfirm).toBe(false);
    const res = await confirm(pid, run.id);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('DRAW_SHORTFALL');
  });

  it('M1 / BR-PRK-04: a two-space flat takes a tandem pair together, when the halves share a pair key', async () => {
    const pid = await newProperty('M1 pair');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'P', floors: 'B1..1', positions: 2, spaces: 2 }]);
    const [a, b] = sortedSpaces(fx);
    await patchSpace(pid, spaceOf(fx, a!), { attributes: { tandem: true, tandemPairKey: 'K1' } });
    await patchSpace(pid, spaceOf(fx, b!), { attributes: { tandem: true, tandemPairKey: 'K1' } });
    await entitle(pid, [
      { scope: 'unit_type', scopeId: flatType(fx), spaces: 0, requiresAccessible: false, requiresEv: false },
      { scope: 'unit', scopeId: unitOf(fx, 'P-G01'), spaces: 2, requiresAccessible: false, requiresEv: false },
    ]);
    for (const seed of [1, 2, 3]) {
      const run = await preview(pid, { towerIds: [fx.towers.P], seed });
      const mine = (run.result.allotments as Array<{ unitId: string; spaceUnitId: string }>)
        .filter((x) => x.unitId === unitOf(fx, 'P-G01'))
        .map((x) => x.spaceUnitId)
        .sort();
      expect(mine).toEqual([spaceOf(fx, a!), spaceOf(fx, b!)].sort());
    }
  });

  it('M1 / BR-PRK-04: a pair half is never handed out singly; a one-space flat gets a plain space', async () => {
    const pid = await newProperty('M1 half');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'H', floors: 'B1..1', positions: 2, spaces: 3 }]);
    const [a, b, plain] = sortedSpaces(fx);
    await patchSpace(pid, spaceOf(fx, a!), { attributes: { tandem: true, tandemPairKey: 'K2' } });
    await patchSpace(pid, spaceOf(fx, b!), { attributes: { tandem: true, tandemPairKey: 'K2' } });
    await entitle(pid, [
      { scope: 'unit_type', scopeId: flatType(fx), spaces: 0, requiresAccessible: false, requiresEv: false },
      { scope: 'unit', scopeId: unitOf(fx, 'H-G01'), spaces: 1, requiresAccessible: false, requiresEv: false },
    ]);
    for (const seed of [1, 2, 3, 4, 5]) {
      const run = await preview(pid, { towerIds: [fx.towers.H], seed });
      expect(run.result.allotments).toEqual([
        expect.objectContaining({ unitId: unitOf(fx, 'H-G01'), spaceUnitId: spaceOf(fx, plain!) }),
      ]);
    }
  });

  it('M1 / PRK-02: a tandem pair key needs tandem true (400)', async () => {
    const pid = await newProperty('M1 key');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'K', floors: 'B1..1', positions: 2, spaces: 1 }]);
    const res = await h.patch(`/properties/${pid}/parking/spaces/${spaceOf(fx, sortedSpaces(fx)[0]!)}`, tok(), {
      attributes: { tandemPairKey: 'K9' },
      version: (await spacesOf(pid))[0]!.version,
    });
    expect(res.status).toBe(400);
  });
});

describe('m1 / BR-PRK-06 a confirmed draw reproduces from its stored snapshot, rules and seed', () => {
  it('m1 / BR-PRK-06: a confirm with extra exclusions stores the final rules; the stored inputs re-run to the stored result', async () => {
    const pid = await newProperty('m1 rules');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'R', floors: 'B1..1', positions: 2, spaces: 2 }]);
    await entitle(pid, perFlat(fx, 1));
    const run = await preview(pid, { towerIds: [fx.towers.R], seed: 21 });
    expect(run.result.canConfirm).toBe(false);
    const excluded = [unitOf(fx, 'R-G01'), unitOf(fx, 'R-G02')];
    const res = await confirm(pid, run.id, { excludedUnitIds: excluded });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = (
      await h.db.superPool.query(
        `SELECT snapshot, rules, seed, result, excluded_unit_ids FROM property_registry.parking_allotment_run WHERE id = $1`,
        [run.id],
      )
    ).rows[0];
    expect(row.rules.excludedUnitIds.sort()).toEqual([...excluded].sort());
    const replay = runDraw(row.snapshot as DrawSnapshot, row.rules as DrawRules, Number(row.seed));
    expect(replay as DrawResult).toEqual(row.result);
  });
});

describe('@concurrency M2 / BR-PRK-01 release and swap of one allotment are serialised and guarded', () => {
  it('M2 / PRK-08: release racing swap on the same allotment: exactly one succeeds and space and allotment states agree', async () => {
    for (let round = 0; round < 3; round++) {
      const pid = await newProperty(`M2 race ${round}`);
      const fx = await parkingFixture(h, tok(), pid, [{ name: 'Q', floors: 'B1..1', positions: 2, spaces: 2 }]);
      const [s1, s2] = sortedSpaces(fx);
      const a = (await allot(pid, spaceOf(fx, s1!), unitOf(fx, 'Q-G01'))).body.id as string;
      const b = (await allot(pid, spaceOf(fx, s2!), unitOf(fx, 'Q-G02'))).body.id as string;
      const [released, swapped] = await Promise.all([
        h.post(`/properties/${pid}/parking/allotments/${a}/release`, tok(), { reason: 'Sold' }),
        h.post(`/properties/${pid}/parking/allotments/swap`, tok(), {
          firstAllotmentId: a,
          secondAllotmentId: b,
          reason: 'Agreed',
        }),
      ]);
      const codes = [released.status, swapped.status].sort();
      expect(codes, `round ${round}`).toEqual([200, 409]);
      const rows = (
        await h.db.superPool.query(
          `SELECT s.unit_id, s.status, count(a.id) FILTER (WHERE a.released_at IS NULL) AS active
             FROM property_registry.parking_space s
             LEFT JOIN property_registry.parking_allotment a ON a.space_unit_id = s.unit_id
            WHERE s.property_id = $1 GROUP BY s.unit_id, s.status`,
          [pid],
        )
      ).rows;
      for (const r of rows) {
        expect(Number(r.active), `round ${round}`).toBeLessThanOrEqual(1);
        expect(r.status === 'allotted', `round ${round}`).toBe(Number(r.active) === 1);
      }
    }
  });
});

describe('m2 / BR-PRK-07 a double confirm is a 409 INVALID_STATE, not a server error', () => {
  it('@concurrency m2 / BR-PRK-07: two parallel confirms of one previewed run: one 200, the other 409 INVALID_STATE', async () => {
    const pid = await newProperty('m2 double');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'Z', floors: 'B1..1', positions: 2, spaces: 6 }]);
    await entitle(pid, perFlat(fx, 1));
    const run = await preview(pid, { towerIds: [fx.towers.Z], seed: 5 });
    const [x, y] = await Promise.all([confirm(pid, run.id), confirm(pid, run.id)]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    const loser = x.status === 409 ? x : y;
    expect(loser.body.error.code).toBe('INVALID_STATE');
  });
});

describe('m7 / ORG-04 the MODULE_DISABLED message names the module', () => {
  it('m7 / ORG-04: a disabled structure module answers with a message that names it', async () => {
    const res = await expectStatus(await h.get(`/properties/${w.alpha.p2}/units`, tok()), 403);
    expect(res.error.code).toBe('MODULE_DISABLED');
    expect(res.error.message).toBe('The structure module is not enabled for this property');
  });
});

describe('M4 / PRP-02 a unit cannot point at a structure node that is not in its property', () => {
  it('M4 / PRP-02: an unknown structure node on a unit update is a 400 on structureNodeId', async () => {
    const pid = await newProperty('M4 unknown');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'N', floors: 'B1..1', positions: 2, spaces: 1 }]);
    const id = unitOf(fx, 'N-G01');
    const current = await expectStatus(await h.get(`/properties/${pid}/units/${id}`, tok()), 200);
    const res = await h.patch(`/properties/${pid}/units/${id}`, tok(), {
      structureNodeId: h.ids.next(),
      version: current.version,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].field).toBe('structureNodeId');
  });

  it('M4 / BR-ACC-01: a node of another property is a 400 on a unit update, as for create', async () => {
    const pid = await newProperty('M4 cross a');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'X', floors: 'B1..1', positions: 2, spaces: 1 }]);
    const other = await newProperty('M4 cross b');
    await setLevels(h, other, tok());
    const foreign = (await node(h, other, tok(), { name: 'Foreign tower' })).id as string;
    const id = unitOf(fx, 'X-G01');
    const current = await expectStatus(await h.get(`/properties/${pid}/units/${id}`, tok()), 200);
    const res = await h.patch(`/properties/${pid}/units/${id}`, tok(), {
      structureNodeId: foreign,
      version: current.version,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].field).toBe('structureNodeId');
  });
});

describe('m3 / PRP-07 occupant data needs member:read as well as structure:read', () => {
  it('m3 / PRP-07: a property manager (structure:read and member:read) sees the occupant section with a visibility flag', async () => {
    const pid = await newProperty('m3 pm');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'O', floors: 'B1..1', positions: 1, spaces: 1 }]);
    const detail = await expectStatus(await h.get(`/properties/${pid}/units/${unitOf(fx, 'O-G01')}`, tok()), 200);
    expect(detail.occupantsVisible).toBe(true);
    expect(detail.occupants).toEqual([]);
  });
});

describe('m3 / PRP-07 occupant data is hidden while the members module is off', () => {
  it('m3 / PRP-07: Given the members module is off, When a unit is read or filtered by occupant name, Then no occupants are returned and the filter is MODULE_DISABLED', async () => {
    const pid = await newProperty('m3 module off');
    const fx = await parkingFixture(h, tok(), pid, [{ name: 'Y', floors: 'B1..1', positions: 1, spaces: 1 }]);
    const off = await h.patch(`/properties/${pid}/modules`, tok(), { version: 1, modules: { members: false } });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const detail = await expectStatus(await h.get(`/properties/${pid}/units/${unitOf(fx, 'Y-G01')}`, tok()), 200);
    expect(detail.occupantsVisible).toBe(false);
    expect(detail.occupants).toEqual([]);
    const filtered = await h.get(`/properties/${pid}/units`, tok(), { occupantName: 'Asha' });
    expect(filtered.status).toBe(403);
    expect(filtered.body.error.code).toBe('MODULE_DISABLED');
  });
});
