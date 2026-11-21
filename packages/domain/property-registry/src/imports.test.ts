import { describe, expect, it } from 'vitest';
import { parseCsv } from '@propsquare/shared-kernel';
import { planAllotmentImport } from './allotment-import';
import { planUnitImport, UNIT_IMPORT_HEADERS } from './unit-import';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const TOWER_A = id(200);
const TOWER_Z = id(201);

const csv = (text: string) => {
  const r = parseCsv(text);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
};

const unitLookups = {
  unitTypeByName: new Map([
    ['flat', { id: id(10), kind: 'flat' as const }],
    ['villa', { id: id(11), kind: 'flat' as const }],
    ['parking', { id: id(12), kind: 'parking' as const }],
  ]),
  nodeByPath: new Map([
    ['tower a/5', { id: id(30), kind: 'residential_floor' as const }],
    ['tower a/b1', { id: id(31), kind: 'basement' as const }],
  ]),
  takenCodes: new Set(['a-999']),
};

describe('PRP-04 unit CSV import: row-level validation', () => {
  it('PRP-04: valid rows are returned and invalid rows are reported with line numbers', () => {
    const parsed = csv(
      [
        UNIT_IMPORT_HEADERS.join(','),
        'A-101,Flat,Tower A/5,1250.50,sqft,3,occupied',
        ',Flat,Tower A/5,,,,',
        'A-102,Shed,Tower A/5,,,,',
        'A-103,Flat,Tower Q/5,,,,',
        'A-999,Flat,Tower A/5,,,,',
        'A-104,Flat,Tower A/B1,,,,',
        'A-105,Flat,Tower A/5,100,acre,,',
        'A-106,Flat,Tower A/5,,,11,',

        'A-107,Flat,Tower A/5,,,,on hold',
        'A-108,Parking,Tower A/5,,,,',
      ].join('\n'),
    );
    const r = planUnitImport(parsed, unitLookups);
    expect(r.valid.map((v) => v.code)).toEqual(['A-101']);
    expect(r.valid[0]).toMatchObject({
      unitTypeId: id(10),
      structureNodeId: id(30),
      areaX100: 125050n,
      areaUom: 'sqft',
      bedrooms: 3,
      status: 'occupied',
    });
    const lines = r.errors.map((e) => e.line);
    expect(lines).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('PRP-04: codes repeated inside the file are reported on the second occurrence', () => {
    const parsed = csv([UNIT_IMPORT_HEADERS.join(','), 'A-1,Flat,Tower A/5,,,,', 'A-1,Flat,Tower A/5,,,,'].join('\n'));
    const r = planUnitImport(parsed, unitLookups);
    expect(r.valid).toHaveLength(1);
    expect(r.errors).toEqual([expect.objectContaining({ line: 3, field: 'code' })]);
  });

  it('PRP-04: a file without the required headers is rejected as a whole', () => {
    const parsed = csv('code,unitType\nA-1,Flat');
    const r = planUnitImport(parsed, unitLookups);
    expect(r.valid).toEqual([]);
    expect(r.errors[0]?.line).toBe(1);
  });

  it('PRP-04: 250 valid rows and 3 deliberate errors give exactly 3 reported rows (E2E-01 shape)', () => {
    const rows = Array.from({ length: 250 }, (_, i) => `U-${i + 1},Flat,Tower A/5,,,,`);
    rows[10] = 'U-1,Flat,Tower A/5,,,,';
    rows[20] = 'U-21,Flat,Nowhere/5,,,,';
    rows[30] = ',Flat,Tower A/5,,,,';
    const r = planUnitImport(csv([UNIT_IMPORT_HEADERS.join(','), ...rows].join('\n')), unitLookups);
    expect(r.errors).toHaveLength(3);
    expect(r.valid).toHaveLength(247);
  });
});

describe('PRK-06 imported allotment validated with the same rules as the draw', () => {
  const lookups = {
    spaceByCode: new Map([
      ['p-1', { unitId: id(50), status: 'assignable' as const, servingTowerIds: [TOWER_A] }],
      ['p-2', { unitId: id(51), status: 'assignable' as const, servingTowerIds: [TOWER_Z] }],
      ['p-3', { unitId: id(52), status: 'locked' as const, servingTowerIds: [TOWER_A] }],
      ['p-4', { unitId: id(53), status: 'allotted' as const, servingTowerIds: [TOWER_A] }],
    ]),
    flatByCode: new Map([
      ['a-101', { unitId: id(60), kind: 'flat' as const, ancestry: [TOWER_A, id(61)] }],
      ['z-101', { unitId: id(62), kind: 'flat' as const, ancestry: [TOWER_Z, id(63)] }],
      ['pk-1', { unitId: id(64), kind: 'parking' as const, ancestry: [TOWER_A] }],
    ]),
  };

  it('PRK-06: valid rows pass; invalid rows are reported row by row', () => {
    const parsed = csv(
      [
        'spaceCode,flatCode',
        'P-1,A-101',
        'P-2,A-101',
        'P-3,A-101',
        'P-4,A-101',
        'P-9,A-101',
        'P-1,Z-101',
        'P-2,Z-101',
        'P-1,PK-1',
      ].join('\n'),
    );
    const r = planAllotmentImport(parsed, lookups);
    expect(r.valid).toEqual([
      { line: 2, spaceUnitId: id(50), unitId: id(60) },
      { line: 8, spaceUnitId: id(51), unitId: id(62) },
    ]);
    const byLine = Object.fromEntries(r.errors.map((e) => [e.line, e.message]));
    expect(Object.keys(byLine).map(Number)).toEqual([3, 4, 5, 6, 7, 9]);
    expect(byLine[3]).toMatch(/tower/i);
    expect(byLine[7]).toMatch(/already/i);
  });

  it('BR-PRK-01: the same space appearing twice in one file is rejected on the second row', () => {
    const parsed = csv(['spaceCode,flatCode', 'P-1,A-101', 'P-1,Z-101'].join('\n'));
    const r = planAllotmentImport(parsed, lookups);
    expect(r.valid).toHaveLength(1);
    expect(r.errors[0]?.line).toBe(3);
  });

  it('BR-PRK-09: an import that fails BR-PRK-01 or BR-PRK-03 writes nothing for the failing row', () => {
    const parsed = csv(['spaceCode,flatCode', 'P-2,A-101'].join('\n'));
    const r = planAllotmentImport(parsed, lookups);
    expect(r.valid).toEqual([]);
    expect(r.errors).toHaveLength(1);
  });
});
