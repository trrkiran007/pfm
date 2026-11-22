import { describe, expect, it } from 'vitest';
import {
  canHoldUnitKind,
  createStructureNode,
  expandFloorRange,
  floorLabel,
  parseFloorLabel,
  rollUpAreas,
  setStructureLevels,
  type StructureNode,
} from './structure';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const T = id(1);
const P = id(2);
const LEVELS = [
  { level: 1, name: 'Phase' },
  { level: 2, name: 'Tower' },
  { level: 3, name: 'Floor' },
];
const ctx = (nodeId: string) => ({ id: nodeId, tenantId: T, propertyId: P });

function node(n: number, parent: StructureNode | null, name: string, extra: object = {}): StructureNode {
  const r = createStructureNode(ctx(id(n)), LEVELS, parent, { name, ...extra });
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

describe('PRP-10 floor labels and physical order', () => {
  it('PRP-10: B8 is -8, G is 0 and 60 is 60', () => {
    expect(parseFloorLabel('B8')).toEqual({ ok: true, value: -8 });
    expect(parseFloorLabel('G')).toEqual({ ok: true, value: 0 });
    expect(parseFloorLabel('60')).toEqual({ ok: true, value: 60 });
    expect(parseFloorLabel('b2')).toEqual({ ok: true, value: -2 });
  });

  it('PRP-10: invalid labels are rejected', () => {
    expect(parseFloorLabel('X1').ok).toBe(false);
    expect(parseFloorLabel('B0').ok).toBe(false);
    expect(parseFloorLabel('').ok).toBe(false);
    expect(parseFloorLabel('1.5').ok).toBe(false);
  });

  it('PRP-10: sort index maps back to the display label', () => {
    expect(floorLabel(-8)).toBe('B8');
    expect(floorLabel(0)).toBe('G');
    expect(floorLabel(12)).toBe('12');
  });

  it('PRP-10: B2..20 expands to B2, B1, G, 1..20 in physical order', () => {
    const r = expandFloorRange('B2..20');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toHaveLength(23);
    expect(r.value.slice(0, 3)).toEqual([-2, -1, 0]);
    expect(r.value[r.value.length - 1]).toBe(20);
    expect([...r.value].sort((a, b) => a - b)).toEqual(r.value);
  });

  it('PRP-10: a range must ascend and stay within 200 floors', () => {
    expect(expandFloorRange('5..1').ok).toBe(false);
    expect(expandFloorRange('1..500').ok).toBe(false);
  });

  it('PRP-10: nodes created from labels carry sortIndex and displayLabel', () => {
    const b2 = createStructureNode(ctx(id(10)), LEVELS, null, { name: 'x', floorLabel: 'B2' });
    expect(b2.ok && b2.value.sortIndex).toBe(-2);
    expect(b2.ok && b2.value.displayLabel).toBe('B2');
  });
});

describe('PRP-09 structure depth and levels', () => {
  it('PRP-09: up to six levels are accepted', () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ level: i + 1, name: `L${i + 1}` }));
    expect(setStructureLevels([], six, {}).ok).toBe(true);
  });

  it('PRP-09: a seventh level is rejected', () => {
    const seven = Array.from({ length: 7 }, (_, i) => ({ level: i + 1, name: `L${i + 1}` }));
    expect(setStructureLevels([], seven, {}).ok).toBe(false);
  });

  it('PRP-09: node level equals parent level plus one and the path is materialised', () => {
    const phase = node(20, null, 'Phase 1');
    const tower = node(21, phase, 'Tower A');
    expect(phase.level).toBe(1);
    expect(tower.level).toBe(2);
    expect(tower.path).toBe(`/${id(20)}/${id(21)}/`);
  });

  it('PRP-09: nodes beyond depth six cannot be created', () => {
    const deep = Array.from({ length: 6 }, (_, i) => ({ level: i + 1, name: `L${i + 1}` }));
    let parent: StructureNode | null = null;
    for (let i = 0; i < 6; i++) {
      const r = createStructureNode(ctx(id(30 + i)), deep, parent, { name: `n${i}` });
      if (!r.ok) throw new Error(r.error.message);
      parent = r.value;
    }
    expect(parent?.level).toBe(6);
    const r = createStructureNode(ctx(id(99)), deep, parent, { name: 'too deep' });
    expect(r.ok).toBe(false);
  });

  it('PRP-09: unlimited nodes per level', () => {
    const phase = node(40, null, 'Phase');
    for (let i = 0; i < 60; i++) node(100 + i, phase, `Tower ${i}`);
    expect(phase.level).toBe(1);
  });
});

describe('PRP-01 level names', () => {
  it('PRP-01: levels must be contiguous from 1 and named', () => {
    expect(setStructureLevels([], [{ level: 2, name: 'Tower' }], {}).ok).toBe(false);
    expect(setStructureLevels([], [{ level: 1, name: '  ' }], {}).ok).toBe(false);
    expect(setStructureLevels([], LEVELS, {}).ok).toBe(true);
  });

  it('PRP-01: a level that still holds nodes cannot be removed', () => {
    const r = setStructureLevels(LEVELS, LEVELS.slice(0, 2), { 3: 12 });
    expect(r.ok).toBe(false);
  });

  it('PRP-01: a node cannot be created on a level without a name', () => {
    const r = createStructureNode(ctx(id(50)), [{ level: 1, name: 'Phase' }], null, { name: 'x' });
    expect(r.ok).toBe(true);
    const phase = r.ok ? r.value : null;
    const bad = createStructureNode(ctx(id(51)), [{ level: 1, name: 'Phase' }], phase, { name: 'y' });
    expect(bad.ok).toBe(false);
  });
});

describe('PRP-11 node kinds', () => {
  it('PRP-11: a basement floor defaults to kind basement, a positive floor to residential_floor', () => {
    const b1 = createStructureNode(ctx(id(60)), LEVELS, null, { name: 'B1', floorLabel: 'B1' });
    const f5 = createStructureNode(ctx(id(61)), LEVELS, null, { name: '5', floorLabel: '5' });
    expect(b1.ok && b1.value.kind).toBe('basement');
    expect(f5.ok && f5.value.kind).toBe('residential_floor');
  });

  it('PRP-11: an explicit kind overrides the default', () => {
    const r = createStructureNode(ctx(id(62)), LEVELS, null, { name: 'Pool', kind: 'amenity_floor' });
    expect(r.ok && r.value.kind).toBe('amenity_floor');
  });

  it('PRP-11: flats cannot be placed on a basement; parking can', () => {
    expect(canHoldUnitKind('basement', 'flat')).toBe(false);
    expect(canHoldUnitKind('basement', 'parking')).toBe(true);
    expect(canHoldUnitKind('residential_floor', 'flat')).toBe(true);
    expect(canHoldUnitKind('terrace', 'flat')).toBe(true);
  });
});

describe('PRP-13 area roll-up', () => {
  it('PRP-13: a parent shows the sum of its descendants in hundredths', () => {
    const club = node(70, null, 'Clubhouse', {});
    const f1 = node(71, club, 'Level 1', { areaX100: 1000000n });
    const hall = node(72, f1, 'Hall', { areaX100: 5025n });
    const sums = rollUpAreas([club, f1, hall]);
    expect(sums.get(club.id)).toBe(1005025n);
    expect(sums.get(hall.id)).toBe(5025n);
  });

  it('PRP-13: a node with its own area and children adds both', () => {
    const phase = node(80, null, 'P', { areaX100: 100n });
    const tower = node(81, phase, 'T', { areaX100: 250n });
    const sums = rollUpAreas([phase, tower]);
    expect(sums.get(phase.id)).toBe(350n);
  });
});

describe('PRP-02/PRP-09 helpers', () => {
  it('PRP-09: a node name is required and trimmed', () => {
    const r = createStructureNode(ctx(id(90)), LEVELS, null, { name: '   ' });
    expect(r.ok).toBe(false);
    const t = createStructureNode(ctx(id(91)), LEVELS, null, { name: '  Tower A  ' });
    expect(t.ok && t.value.name).toBe('Tower A');
  });
});
