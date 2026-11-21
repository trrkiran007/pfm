import { describe, expect, it } from 'vitest';
import { createStructureNode, type StructureNode } from './structure';
import {
  createUnit,
  createUnitType,
  formatArea,
  MAX_CUSTOM_ATTRIBUTES,
  parseArea,
  uniqueCodeIssues,
  updateUnit,
  type Unit,
  type UnitType,
} from './units';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const T = id(1);
const P = id(2);
const LEVELS = [
  { level: 1, name: 'Tower' },
  { level: 2, name: 'Floor' },
];
const ctx = (n: number) => ({ id: id(n), tenantId: T, propertyId: P });

function floorNode(n: number, label: string): StructureNode {
  const r = createStructureNode(ctx(n), LEVELS, null, { name: label, floorLabel: label });
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

const flatType: UnitType = {
  id: id(10),
  tenantId: T,
  propertyId: P,
  name: 'Flat',
  kind: 'flat',
  defaultFeePlanId: null,
  version: 1,
};

const input = { code: 'A-101', unitTypeId: flatType.id, structureNodeId: null, status: 'vacant' as const };

describe('PRP-03 unit types', () => {
  it('PRP-03: a unit type has a name and a kind', () => {
    const r = createUnitType(id(11), ctx(0), { name: 'Villa', kind: 'flat' });
    expect(r.ok && r.value.name).toBe('Villa');
  });

  it('PRP-03: an unknown kind or a blank name is rejected', () => {
    expect(createUnitType(id(11), ctx(0), { name: '  ', kind: 'flat' }).ok).toBe(false);
    expect(createUnitType(id(11), ctx(0), { name: 'X', kind: 'shed' as never }).ok).toBe(false);
  });
});

describe('PRP-02 units', () => {
  it('PRP-02: a unit has a code, a type, a structure node, an area and a status', () => {
    const node = floorNode(20, '5');
    const r = createUnit(
      id(21),
      ctx(0),
      { ...input, structureNodeId: node.id, area: '1250.5', areaUom: 'sqft', bedrooms: 3 },
      {
        unitType: flatType,
        node,
        parent: null,
      },
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.code).toBe('A-101');
    expect(r.value.areaX100).toBe(125050n);
    expect(r.value.areaUom).toBe('sqft');
    expect(r.value.bedrooms).toBe(3);
    expect(r.value.version).toBe(1);
  });

  it('PRP-02: area is stored as integer hundredths and shown with two places', () => {
    expect(parseArea('1250')).toEqual({ ok: true, value: 125000n });
    expect(parseArea('0.5')).toEqual({ ok: true, value: 50n });
    expect(formatArea(125050n)).toBe('1250.50');
    expect(formatArea(5n)).toBe('0.05');
    expect(parseArea('12.345').ok).toBe(false);
    expect(parseArea('-3').ok).toBe(false);
    expect(parseArea('1e3').ok).toBe(false);
  });

  it('PRP-02: area requires a unit of measure (sqft or sqm)', () => {
    const r = createUnit(id(22), ctx(0), { ...input, area: '900' }, { unitType: flatType, node: null, parent: null });
    expect(r.ok).toBe(false);
    const bad = createUnit(
      id(23),
      ctx(0),
      { ...input, area: '900', areaUom: 'acre' as never },
      {
        unitType: flatType,
        node: null,
        parent: null,
      },
    );
    expect(bad.ok).toBe(false);
  });

  it('PRP-02: custom attributes are limited to ten keys', () => {
    const many = Object.fromEntries(Array.from({ length: MAX_CUSTOM_ATTRIBUTES + 1 }, (_, i) => [`k${i}`, i]));
    const r = createUnit(
      id(24),
      ctx(0),
      { ...input, customAttributes: many },
      { unitType: flatType, node: null, parent: null },
    );
    expect(r.ok).toBe(false);
    const ok = createUnit(
      id(25),
      ctx(0),
      { ...input, customAttributes: { balcony: true, facing: 'east', floorsAbove: 2 } },
      { unitType: flatType, node: null, parent: null },
    );
    expect(ok.ok && ok.value.customAttributes).toEqual({ balcony: true, facing: 'east', floorsAbove: 2 });
  });

  it('PRP-02: custom attribute values must be text, number, boolean or null', () => {
    const r = createUnit(
      id(26),
      ctx(0),
      { ...input, customAttributes: { nested: { a: 1 } } as never },
      {
        unitType: flatType,
        node: null,
        parent: null,
      },
    );
    expect(r.ok).toBe(false);
  });

  it('PRP-02: a unit code is required and at most 40 characters', () => {
    const base = { unitType: flatType, node: null, parent: null };
    expect(createUnit(id(27), ctx(0), { ...input, code: '' }, base).ok).toBe(false);
    expect(createUnit(id(27), ctx(0), { ...input, code: 'X'.repeat(41) }, base).ok).toBe(false);
  });

  it('PRP-02: a flat cannot be placed on a basement node', () => {
    const basement = floorNode(30, 'B1');
    const r = createUnit(
      id(31),
      ctx(0),
      { ...input, structureNodeId: basement.id },
      {
        unitType: flatType,
        node: basement,
        parent: null,
      },
    );
    expect(r.ok).toBe(false);
  });

  it('PRP-02: a parking-kind type is created through the parking endpoints, not as a flat', () => {
    const parkingType: UnitType = { ...flatType, id: id(12), kind: 'parking', name: 'Parking' };
    const r = createUnit(
      id(32),
      ctx(0),
      { ...input, unitTypeId: parkingType.id },
      {
        unitType: parkingType,
        node: null,
        parent: null,
      },
    );
    expect(r.ok).toBe(false);
  });

  it('PRP-02 PATCH: status, area and attributes change and bump the version', () => {
    const u = createUnit(id(33), ctx(0), input, { unitType: flatType, node: null, parent: null });
    if (!u.ok) throw new Error('setup');
    const r = updateUnit(
      u.value as Unit,
      { status: 'occupied', area: '800', areaUom: 'sqm' },
      { node: null, unitType: flatType },
    );
    expect(r.ok && r.value.status).toBe('occupied');
    expect(r.ok && r.value.areaUom).toBe('sqm');
    expect(r.ok && r.value.version).toBe(2);
  });

  it('PRP-02: a status outside occupied, vacant and blocked is rejected', () => {
    const r = createUnit(
      id(34),
      ctx(0),
      { ...input, status: 'sold' as never },
      {
        unitType: flatType,
        node: null,
        parent: null,
      },
    );
    expect(r.ok).toBe(false);
  });
});

describe('PRP-05 unit codes are unique per property, case-insensitively', () => {
  it('PRP-05: a taken code is reported regardless of case', () => {
    expect(uniqueCodeIssues('a-101', ['A-101', 'B-1'])).toHaveLength(1);
    expect(uniqueCodeIssues('A-102', ['A-101'])).toHaveLength(0);
  });
});

describe('PRP-14 parent unit', () => {
  it('PRP-14: a unit can name a parent unit of the same property', () => {
    const parent: Unit = {
      id: id(40),
      tenantId: T,
      propertyId: P,
      code: 'A-101',
      unitTypeId: flatType.id,
      structureNodeId: null,
      areaX100: null,
      areaUom: null,
      bedrooms: null,
      status: 'vacant',
      customAttributes: {},
      parentUnitId: null,
      version: 1,
    };
    const r = createUnit(
      id(41),
      ctx(0),
      { ...input, code: 'A-101-P', parentUnitId: parent.id },
      {
        unitType: flatType,
        node: null,
        parent,
      },
    );
    expect(r.ok && r.value.parentUnitId).toBe(id(40));
  });

  it('PRP-14: a parent in another property is rejected', () => {
    const parent = { id: id(42), tenantId: T, propertyId: id(99) } as unknown as Unit;
    const r = createUnit(
      id(43),
      ctx(0),
      { ...input, parentUnitId: parent.id },
      {
        unitType: flatType,
        node: null,
        parent,
      },
    );
    expect(r.ok).toBe(false);
  });
});
