import { describe, expect, it } from 'vitest';
import {
  allotSpace,
  flatMatchesSpace,
  freeSpace,
  lockSpace,
  resolveEntitlement,
  setEntitlements,
  setSpaceAttributes,
  setServingTowers,
  unlockSpace,
  validateManualAllotment,
  type ParkingSpace,
} from './parking';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;

const space = (over: Partial<ParkingSpace> = {}): ParkingSpace => ({
  unitId: id(1),
  tenantId: id(100),
  propertyId: id(101),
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
  ...over,
});

describe('PRK-01 parking space attributes', () => {
  it('PRK-01: serving towers must be non-empty and unique', () => {
    expect(setServingTowers(space(), []).ok).toBe(false);
    expect(setServingTowers(space(), [id(3), id(3)]).ok).toBe(false);
    const r = setServingTowers(space(), [id(3), id(4)]);
    expect(r.ok && r.value.servingTowerIds).toEqual([id(3), id(4)]);
  });
});

describe('PRK-03 status assignable, locked, allotted', () => {
  it('PRK-03: a locked space carries a reason and returns to assignable on unlock', () => {
    const locked = lockSpace(space(), 'visitor');
    expect(locked.ok && locked.value.status).toBe('locked');
    expect(locked.ok && locked.value.lockReason).toBe('visitor');
    const back = locked.ok ? unlockSpace(locked.value) : null;
    expect(back && back.ok && back.value.status).toBe('assignable');
    expect(back && back.ok && back.value.lockReason).toBe(null);
  });

  it('PRK-03: a lock needs one of the four reasons', () => {
    expect(lockSpace(space(), 'because' as never).ok).toBe(false);
    expect(lockSpace(space(), 'reserved').ok).toBe(true);
    expect(lockSpace(space(), 'sold_separately').ok).toBe(true);
    expect(lockSpace(space(), 'management_held').ok).toBe(true);
  });

  it('PRK-03: an allotted space cannot be locked; a locked space cannot be allotted', () => {
    const allotted = allotSpace(space());
    expect(allotted.ok && allotted.value.status).toBe('allotted');
    expect(allotted.ok ? lockSpace(allotted.value, 'reserved').ok : true).toBe(false);
    const locked = lockSpace(space(), 'reserved');
    expect(locked.ok ? allotSpace(locked.value).ok : true).toBe(false);
  });

  it('PRK-03: freeing an allotted space makes it assignable again', () => {
    const allotted = allotSpace(space());
    const freed = allotted.ok ? freeSpace(allotted.value) : null;
    expect(freed && freed.ok && freed.value.status).toBe('assignable');
  });

  it('PRK-03: a space that is assignable cannot be released again', () => {
    expect(freeSpace(space()).ok).toBe(false);
  });
});

describe('M1 / PRK-02 tandem pair keys', () => {
  it('M1 / PRK-02: a pair key needs tandem true and at most 40 characters; an empty key is refused', () => {
    expect(setSpaceAttributes(space({ tandem: false }), { tandemPairKey: 'K1' }).ok).toBe(false);
    const ok = setSpaceAttributes(space({ tandem: true }), { tandemPairKey: 'K1' });
    expect(ok.ok && ok.value.tandemPairKey).toBe('K1');
    expect(setSpaceAttributes(space({ tandem: true }), { tandemPairKey: '' }).ok).toBe(false);
    expect(setSpaceAttributes(space({ tandem: true }), { tandemPairKey: 'x'.repeat(41) }).ok).toBe(false);
    const cleared = setSpaceAttributes(space({ tandem: true, tandemPairKey: 'K1' }), { tandemPairKey: null });
    expect(cleared.ok && cleared.value.tandemPairKey).toBe(null);
  });
});

describe('PRK-04 entitlements per unit type with per-flat override', () => {
  const types = [
    { scope: 'unit_type' as const, scopeId: id(10), spaces: 1, requiresAccessible: false, requiresEv: false },
    { scope: 'unit_type' as const, scopeId: id(11), spaces: 2, requiresAccessible: false, requiresEv: true },
  ];

  it('PRK-04: the unit type entitlement applies to its flats', () => {
    const e = resolveEntitlement({ id: id(50), unitTypeId: id(10) }, types, []);
    expect(e).toEqual({ spaces: 1, requiresAccessible: false, requiresEv: false });
  });

  it('PRK-04: a per-flat override wins over the unit type', () => {
    const overrides = [
      { scope: 'unit' as const, scopeId: id(50), spaces: 3, requiresAccessible: true, requiresEv: false },
    ];
    const e = resolveEntitlement({ id: id(50), unitTypeId: id(10) }, types, overrides);
    expect(e).toEqual({ spaces: 3, requiresAccessible: true, requiresEv: false });
  });

  it('PRK-04: a flat with no entitlement needs no spaces', () => {
    expect(resolveEntitlement({ id: id(60), unitTypeId: id(99) }, types, []).spaces).toBe(0);
  });

  it('PRK-04: entitlement counts are 0 to 10 and scope ids are unique', () => {
    expect(setEntitlements([{ ...types[0]!, spaces: 11 }]).ok).toBe(false);
    expect(setEntitlements([types[0]!, types[0]!]).ok).toBe(false);
    expect(setEntitlements(types).ok).toBe(true);
  });
});

describe('BR-PRK-03 a flat is matched only to spaces serving its tower', () => {
  it('BR-PRK-03: a tower A flat never matches a space that serves only tower Z', () => {
    const towerA = id(200);
    const towerZ = id(201);
    expect(flatMatchesSpace([id(1), towerA], { servingTowerIds: [towerZ] })).toBe(false);
    expect(flatMatchesSpace([id(1), towerA], { servingTowerIds: [towerA] })).toBe(true);
  });

  it('BR-PRK-03: a shared podium space serves every tower it lists', () => {
    expect(flatMatchesSpace([id(202)], { servingTowerIds: [id(201), id(202)] })).toBe(true);
  });

  it('BR-PRK-03: manual allotment rejects a space outside the flat tower', () => {
    const r = validateManualAllotment(space({ servingTowerIds: [id(201)] }), { kind: 'flat', ancestry: [id(200)] });
    expect(r.ok).toBe(false);
  });

  it('BR-PRK-03: manual allotment accepts a matching space', () => {
    const r = validateManualAllotment(space({ servingTowerIds: [id(200)] }), { kind: 'flat', ancestry: [id(200)] });
    expect(r.ok).toBe(true);
  });
});

describe('BR-PRK-01 one active allotment per space (domain check)', () => {
  it('BR-PRK-01: only an assignable space can be allotted manually', () => {
    const r = validateManualAllotment(space({ status: 'allotted' }), { kind: 'flat', ancestry: [id(3)] });
    expect(r.ok).toBe(false);
  });

  it('BR-PRK-01: a locked space cannot be allotted manually', () => {
    const r = validateManualAllotment(space({ status: 'locked', lockReason: 'visitor' }), {
      kind: 'flat',
      ancestry: [id(3)],
    });
    expect(r.ok).toBe(false);
  });

  it('BR-PRK-01: the target must be a flat, not a parking space', () => {
    expect(validateManualAllotment(space(), { kind: 'parking', ancestry: [id(3)] }).ok).toBe(false);
  });
});
