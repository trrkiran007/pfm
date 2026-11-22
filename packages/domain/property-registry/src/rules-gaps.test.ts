import { parseCsv } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { planAllotmentImport } from './allotment-import';
import { createStructureNode, pathIds, updateStructureNode } from './structure';
import { setServingTowers, setSpaceAttributes, type ParkingSpace } from './parking';
import { createUnitType, updateUnitType } from './units';

/** Given/When/Then tests for the branches the rule-named suites leave uncovered. */
const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const scope = { tenantId: id(100), propertyId: id(101) };
const space: ParkingSpace = {
  unitId: id(1),
  ...scope,
  locationNodeId: id(2),
  covered: true,
  vehicle: 'car',
  sizeLabel: null,
  ev: false,
  accessible: false,
  tandem: false,
  servingTowerIds: [id(3)],
  status: 'assignable',
  lockReason: null,
  version: 1,
};
const csv = (text: string) => {
  const r = parseCsv(text);
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
};

describe('PRK-02 serving tags are a non-empty set of distinct towers', () => {
  it('PRK-02: Given an empty or repeated tower list, When set, Then it is refused; a valid list bumps the version', () => {
    expect(setServingTowers(space, []).ok).toBe(false);
    expect(setServingTowers(space, [id(3), id(3)]).ok).toBe(false);
    const ok = setServingTowers(space, [id(3), id(4)]);
    expect(ok.ok && ok.value).toMatchObject({ servingTowerIds: [id(3), id(4)], version: 2 });
  });
});

describe('PRK-01 attributes of a parking space', () => {
  it('PRK-01: Given a patch, When it names an unknown vehicle or a size label over 40 characters, Then it is refused', () => {
    expect(setSpaceAttributes(space, { vehicle: 'truck' as never }).ok).toBe(false);
    expect(setSpaceAttributes(space, { sizeLabel: 'x'.repeat(41) }).ok).toBe(false);
  });

  it('PRK-01: Given a partial patch, When applied, Then untouched attributes stay and a null size label clears it', () => {
    const labelled = setSpaceAttributes(space, { sizeLabel: '2.5x5', ev: true });
    expect(labelled.ok && labelled.value).toMatchObject({
      sizeLabel: '2.5x5',
      ev: true,
      covered: true,
      vehicle: 'car',
      version: 2,
    });
    const cleared = labelled.ok ? setSpaceAttributes(labelled.value, { sizeLabel: null }) : labelled;
    expect(cleared.ok && cleared.value.sizeLabel).toBeNull();
    expect(cleared.ok && cleared.value.ev).toBe(true);
  });
});

describe('PRK-06 / BR-PRK-09 allotment import row validation', () => {
  const lookups = {
    spaceByCode: new Map([['p-1', { unitId: id(50), status: 'assignable' as const, servingTowerIds: [id(3)] }]]),
    flatByCode: new Map([['a-1', { unitId: id(60), kind: 'flat' as const, ancestry: [id(3)] }]]),
  };

  it('PRK-06: Given a file without the flatCode column, When planned, Then it is one whole-file error on line 1', () => {
    const r = planAllotmentImport(csv('spaceCode\nP-1'), lookups);
    expect(r.valid).toEqual([]);
    expect(r.errors).toEqual([{ line: 1, message: expect.stringContaining('flatCode') }]);
  });

  it('PRK-06: Given blank cells and unknown codes, When planned, Then each row reports its own field', () => {
    const r = planAllotmentImport(
      csv(['spaceCode,flatCode', ',A-1', 'P-1,', 'P-9,A-1', 'P-1,A-9'].join('\n')),
      lookups,
    );
    expect(r.valid).toEqual([]);
    expect(r.errors.map((e) => `${e.line}:${e.field}`)).toEqual([
      '2:spaceCode',
      '3:flatCode',
      '4:spaceCode',
      '5:flatCode',
    ]);
  });
});

describe('PRP-11 / PRP-01 node and unit type edits', () => {
  const tower = (() => {
    const r = createStructureNode({ id: id(10), ...scope }, [{ level: 1, name: 'Tower' }], null, { name: 'A' });
    if (!r.ok) throw new Error('fixture');
    return r.value;
  })();

  it('PRP-01: Given a node, When renamed blank, given an unknown kind or a negative area, Then each is refused', () => {
    expect(updateStructureNode(tower, { name: '  ' }).ok).toBe(false);
    expect(updateStructureNode(tower, { kind: 'garage' as never }).ok).toBe(false);
    expect(updateStructureNode(tower, { areaX100: -1n }).ok).toBe(false);
  });

  it('PRP-13: Given an area, When it is cleared with null, Then the node has no own area; untouched fields stay', () => {
    const withArea = updateStructureNode(tower, { areaX100: 1050n, name: ' Tower A ' });
    expect(withArea.ok && withArea.value).toMatchObject({ areaX100: 1050n, name: 'Tower A', version: 2 });
    const cleared = withArea.ok ? updateStructureNode(withArea.value, { areaX100: null }) : withArea;
    expect(cleared.ok && cleared.value.areaX100).toBeNull();
    expect(cleared.ok && cleared.value.name).toBe('Tower A');
  });

  it('PRP-09: Given a materialised path, When read, Then the ids run from the root to the node', () => {
    expect(pathIds('/a/b/c/')).toEqual(['a', 'b', 'c']);
    expect(pathIds('/')).toEqual([]);
  });

  it('PRP-03: Given a unit type, When renamed blank or to an unknown kind, Then it is refused; a valid patch bumps the version', () => {
    const type = createUnitType(id(20), scope, { name: 'Flat', kind: 'flat' });
    if (!type.ok) throw new Error('fixture');
    expect(updateUnitType(type.value, { name: ' ' }).ok).toBe(false);
    expect(updateUnitType(type.value, { kind: 'shop' as never }).ok).toBe(false);
    const ok = updateUnitType(type.value, { name: ' 2BHK ', defaultFeePlanId: id(30) });
    expect(ok.ok && ok.value).toMatchObject({ name: '2BHK', kind: 'flat', defaultFeePlanId: id(30), version: 2 });
  });
});
