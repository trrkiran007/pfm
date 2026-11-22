import { describe, expect, it } from 'vitest';
import { runDraw, type DrawFlat, type DrawSnapshot, type DrawSpace } from './draw';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const TOWER_A = id(1000);
const TOWER_Z = id(1001);
const LOC = id(1002);

const flat = (n: number, tower: string, over: Partial<DrawFlat> = {}): DrawFlat => ({
  unitId: id(n),
  code: `F${n}`,
  towerId: tower,
  required: 1,
  requiresAccessible: false,
  requiresEv: false,
  ...over,
});

const space = (n: number, serves: string[], over: Partial<DrawSpace> = {}): DrawSpace => ({
  unitId: id(n),
  code: `P${n}`,
  status: 'assignable',
  accessible: false,
  ev: false,
  tandem: false,
  tandemPairKey: null,
  locationNodeId: LOC,
  servingTowerIds: serves,
  ...over,
});

const RULES = { towerIds: [TOWER_A, TOWER_Z], excludedUnitIds: [] as string[] };

describe('BR-PRK-02 the draw uses only assignable spaces', () => {
  it('BR-PRK-02: locked and allotted spaces are never drawn', () => {
    const snap: DrawSnapshot = {
      towerIds: [TOWER_A],
      flats: [flat(1, TOWER_A)],
      spaces: [
        space(10, [TOWER_A], { status: 'locked' }),
        space(11, [TOWER_A], { status: 'allotted' }),
        space(12, [TOWER_A]),
      ],
    };
    const r = runDraw(snap, { towerIds: [TOWER_A], excludedUnitIds: [] }, 5);
    expect(r.allotments.map((a) => a.spaceUnitId)).toEqual([id(12)]);
    expect(r.leftoverSpaces).toEqual([]);
  });
});

describe('BR-PRK-03 a flat is matched only to spaces whose serving tags include its tower', () => {
  it('BR-PRK-03: tower A flats only get tower A spaces, across seeds', () => {
    const snap: DrawSnapshot = {
      towerIds: [TOWER_A, TOWER_Z],
      flats: [flat(1, TOWER_A), flat(2, TOWER_A), flat(3, TOWER_Z)],
      spaces: [space(10, [TOWER_A]), space(11, [TOWER_A]), space(12, [TOWER_Z]), space(13, [TOWER_Z])],
    };
    for (let seed = 1; seed <= 25; seed++) {
      const r = runDraw(snap, RULES, seed);
      for (const a of r.allotments) {
        const f = snap.flats.find((x) => x.unitId === a.unitId)!;
        const s = snap.spaces.find((x) => x.unitId === a.spaceUnitId)!;
        expect(s.servingTowerIds).toContain(f.towerId);
      }
      expect(r.canConfirm).toBe(true);
    }
  });

  it('BR-PRK-03: a shared podium space can be used by either tower but only once', () => {
    const snap: DrawSnapshot = {
      towerIds: [TOWER_A, TOWER_Z],
      flats: [flat(1, TOWER_A), flat(2, TOWER_Z)],
      spaces: [space(10, [TOWER_A, TOWER_Z])],
    };
    const r = runDraw(snap, RULES, 3);
    expect(r.allotments).toHaveLength(1);
    expect(r.canConfirm).toBe(false);
  });
});

describe('BR-PRK-04 matching order: accessible, EV, two-space (tandem first), others', () => {
  it('BR-PRK-04: a flat needing an accessible space is served before flats in later groups', () => {
    const snap: DrawSnapshot = {
      towerIds: [TOWER_A],
      flats: [flat(1, TOWER_A), flat(2, TOWER_A, { requiresAccessible: true })],
      spaces: [space(10, [TOWER_A], { accessible: true }), space(11, [TOWER_A])],
    };
    const r = runDraw(snap, { towerIds: [TOWER_A], excludedUnitIds: [] }, 11);
    const accessibleFlat = r.allotments.find((a) => a.unitId === id(2));
    expect(accessibleFlat?.spaceUnitId).toBe(id(10));
  });

  it('BR-PRK-04: a two-space flat takes a tandem pair (same pair key) before others', () => {
    const snap: DrawSnapshot = {
      towerIds: [TOWER_A],
      flats: [flat(1, TOWER_A, { required: 2 })],
      spaces: [
        space(10, [TOWER_A], { tandem: true, tandemPairKey: null, locationNodeId: id(8) }),
        space(11, [TOWER_A], { tandem: true, tandemPairKey: 'K1', locationNodeId: id(8) }),
        space(12, [TOWER_A], { tandem: true, tandemPairKey: 'K1', locationNodeId: id(8) }),
      ],
    };
    const r = runDraw(snap, { towerIds: [TOWER_A], excludedUnitIds: [] }, 4);
    const got = r.allotments.map((a) => a.spaceUnitId).sort();
    expect(got).toEqual([id(11), id(12)]);
  });

  it('M1 / BR-PRK-04: a tandem space without a pair key is not a pair: two-space flats do not get two halves', () => {
    const snap: DrawSnapshot = {
      towerIds: [TOWER_A],
      flats: [flat(1, TOWER_A, { required: 2 })],
      spaces: [
        space(10, [TOWER_A], { tandem: true, locationNodeId: id(8) }),
        space(11, [TOWER_A], { tandem: true, locationNodeId: id(8) }),
        space(12, [TOWER_A], { locationNodeId: id(8) }),
      ],
    };
    const r = runDraw(snap, { towerIds: [TOWER_A], excludedUnitIds: [] }, 4);
    expect(r.allotments).toHaveLength(2);
    expect(r.canConfirm).toBe(true);
  });

  it('M1 / BR-PRK-04: a pair half whose partner is not free is never handed out singly', () => {
    const snap: DrawSnapshot = {
      towerIds: [TOWER_A],
      flats: [flat(1, TOWER_A, { required: 1 })],
      spaces: [
        space(10, [TOWER_A], { tandem: true, tandemPairKey: 'K2', locationNodeId: id(8) }),
        space(11, [TOWER_A], { tandem: true, tandemPairKey: 'K2', locationNodeId: id(8), status: 'locked' }),
        space(12, [TOWER_A], { locationNodeId: id(8) }),
      ],
    };
    for (let seed = 1; seed <= 6; seed++) {
      const r = runDraw(snap, { towerIds: [TOWER_A], excludedUnitIds: [] }, seed);
      expect(r.allotments.map((a) => a.spaceUnitId)).toEqual([id(12)]);
    }
  });

  it('M1 / BR-PRK-04: one space that is both accessible and EV serves a flat needing both; never more than required', () => {
    const snap: DrawSnapshot = {
      towerIds: [TOWER_A],
      flats: [flat(1, TOWER_A, { required: 1, requiresAccessible: true, requiresEv: true })],
      spaces: [
        space(10, [TOWER_A], { accessible: true, ev: false }),
        space(11, [TOWER_A], { ev: true, accessible: false }),
        space(12, [TOWER_A], { accessible: true, ev: true }),
      ],
    };
    const r = runDraw(snap, { towerIds: [TOWER_A], excludedUnitIds: [] }, 2);
    expect(r.allotments.map((a) => a.spaceUnitId)).toEqual([id(12)]);
    expect(r.unmatchedFlats).toEqual([]);
    expect(r.towers[0]).toMatchObject({ requiredSpaces: 1, allottedSpaces: 1, shortfall: 0, canConfirm: true });
  });

  it('M1 / BR-PRK-04: a flat whose attribute no free space meets gets no space and the unmet attribute is named', () => {
    const snap: DrawSnapshot = {
      towerIds: [TOWER_A],
      flats: [flat(1, TOWER_A, { required: 1, requiresAccessible: true })],
      spaces: [space(10, [TOWER_A]), space(11, [TOWER_A])],
    };
    const r = runDraw(snap, { towerIds: [TOWER_A], excludedUnitIds: [] }, 2);
    expect(r.allotments).toEqual([]);
    expect(r.unmatchedFlats).toEqual([
      { unitId: id(1), towerId: TOWER_A, required: 1, allotted: 0, shortfall: 1, unmetAttributes: ['accessible'] },
    ]);
    expect(r.canConfirm).toBe(false);
  });

  it('BR-PRK-04: the order within a group is random but reproducible', () => {
    const flats = Array.from({ length: 6 }, (_, i) => flat(i + 1, TOWER_A));
    const spaces = Array.from({ length: 6 }, (_, i) => space(i + 10, [TOWER_A]));
    const snap: DrawSnapshot = { towerIds: [TOWER_A], flats, spaces };
    const rules = { towerIds: [TOWER_A], excludedUnitIds: [] };
    const seeds = Array.from({ length: 10 }, (_, s) => JSON.stringify(runDraw(snap, rules, s + 1).allotments));
    expect(new Set(seeds).size).toBeGreaterThan(1);
  });
});

describe('BR-PRK-05 shortfall blocks confirmation until staff add spaces or exclude flats', () => {
  const snap: DrawSnapshot = {
    towerIds: [TOWER_A, TOWER_Z],
    flats: [flat(1, TOWER_A), flat(2, TOWER_Z, { required: 2 }), flat(3, TOWER_Z)],
    spaces: [space(10, [TOWER_A]), space(11, [TOWER_Z]), space(12, [TOWER_Z])],
  };

  it('BR-PRK-05: a tower with fewer spaces than its entitlement reports the shortfall and cannot confirm', () => {
    const r = runDraw(snap, RULES, 2);
    const z = r.towers.find((t) => t.towerId === TOWER_Z)!;
    expect(z.requiredSpaces).toBe(3);
    expect(z.allottedSpaces).toBe(2);
    expect(z.shortfall).toBe(1);
    expect(z.canConfirm).toBe(false);
    expect(r.canConfirm).toBe(false);
    // Two-space flats are matched before others, so the single-space flat is the unmatched one.
    expect(r.unmatchedFlats.map((u) => u.unitId)).toEqual([id(3)]);
    expect(r.unmatchedFlats[0]).toMatchObject({ required: 1, allotted: 0, shortfall: 1 });
  });

  it('BR-PRK-05: excluding the short flat makes the tower confirmable', () => {
    const r = runDraw(snap, { towerIds: [TOWER_A, TOWER_Z], excludedUnitIds: [id(3)] }, 2);
    expect(r.towers.find((t) => t.towerId === TOWER_Z)?.shortfall).toBe(0);
    expect(r.canConfirm).toBe(true);
    expect(r.allotments.some((a) => a.unitId === id(3))).toBe(false);
  });

  it('BR-PRK-05: nothing is allotted partially; the short flat stays unallotted while blocking', () => {
    const r = runDraw(snap, RULES, 2);
    expect(r.allotments.filter((a) => a.unitId === id(3))).toHaveLength(0);
    expect(r.canConfirm).toBe(false);
  });
});

describe('BR-PRK-06 reproducible draw', () => {
  const snap: DrawSnapshot = {
    towerIds: [TOWER_A],
    flats: Array.from({ length: 8 }, (_, i) => flat(i + 1, TOWER_A, { requiresEv: i % 3 === 0 })),
    spaces: Array.from({ length: 10 }, (_, i) => space(i + 20, [TOWER_A], { ev: i < 3 })),
  };
  const rules = { towerIds: [TOWER_A], excludedUnitIds: [] };

  it('BR-PRK-06: the same snapshot, rules and seed give the identical result', () => {
    expect(runDraw(snap, rules, 777)).toEqual(runDraw(snap, rules, 777));
  });

  it('BR-PRK-06: input order does not change the result', () => {
    const shuffledSnap: DrawSnapshot = {
      ...snap,
      flats: [...snap.flats].reverse(),
      spaces: [...snap.spaces].reverse(),
    };
    expect(runDraw(shuffledSnap, rules, 777)).toEqual(runDraw(snap, rules, 777));
  });

  it('BR-PRK-06: the seed is echoed in the result', () => {
    expect(runDraw(snap, rules, 12).seed).toBe(12);
  });

  it('BR-PRK-06: a realistic high-rise snapshot reproduces exactly with the same seed', () => {
    const towers = [TOWER_A, TOWER_Z];
    const flats: DrawFlat[] = [];
    const spaces: DrawSpace[] = [];
    for (let f = 0; f < 80; f++) flats.push(flat(500 + f, f < 40 ? TOWER_A : TOWER_Z, { required: 1 }));
    for (let s = 0; s < 45; s++)
      spaces.push(space(900 + s, [TOWER_A, TOWER_Z].slice(0, s < 40 ? 1 : 2), { locationNodeId: id(s % 4) }));
    const big: DrawSnapshot = { towerIds: towers, flats, spaces };
    const a = runDraw(big, { towerIds: towers, excludedUnitIds: [] }, 20260101);
    const b = runDraw(big, { towerIds: towers, excludedUnitIds: [] }, 20260101);
    expect(a).toEqual(b);
    expect(new Set(a.allotments.map((x) => x.spaceUnitId)).size).toBe(a.allotments.length);
  });
});

describe('BR-PRK-07 a draw result is a pure value and never mutates the snapshot', () => {
  it('BR-PRK-07: the snapshot is left untouched', () => {
    const snap: DrawSnapshot = { towerIds: [TOWER_A], flats: [flat(1, TOWER_A)], spaces: [space(10, [TOWER_A])] };
    const before = JSON.stringify(snap);
    runDraw(snap, { towerIds: [TOWER_A], excludedUnitIds: [] }, 1);
    expect(JSON.stringify(snap)).toBe(before);
  });
});
