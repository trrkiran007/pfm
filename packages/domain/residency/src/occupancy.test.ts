import { describe, expect, it } from 'vitest';
import {
  changePrimaryContact,
  createOccupancy,
  endOccupancy,
  isActiveOn,
  assertSinglePrimaryPerUnit,
  type Occupancy,
} from './occupancy';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const U = id(10);
const scope = { tenantId: id(1), propertyId: id(2), unitId: U };

function occ(n: number, memberId: string, over: Partial<Occupancy> = {}): Occupancy {
  const r = createOccupancy(
    { ...scope, id: id(100 + n) },
    {
      memberId,
      type: 'owner',
      startDate: '2026-01-01',
      endDate: null,
      isPrimary: false,
    },
  );
  if (!r.ok) throw new Error(r.error.message);
  return { ...r.value, ...over };
}

describe('MEM-02 occupancy', () => {
  it('MEM-02: an occupancy has a type, a start date and an optional end date', () => {
    const r = createOccupancy(
      { ...scope, id: id(1) },
      { memberId: id(5), type: 'tenant_occupant', startDate: '2026-03-01', endDate: '2027-03-01', isPrimary: false },
    );
    expect(r.ok && r.value.type).toBe('tenant_occupant');
  });

  it('MEM-02: type must be owner, tenant_occupant, family or lessee', () => {
    expect(
      createOccupancy(
        { ...scope, id: id(1) },
        { memberId: id(5), type: 'guest' as never, startDate: '2026-03-01', endDate: null, isPrimary: false },
      ).ok,
    ).toBe(false);
  });

  it('MEM-02: end date must be after start date; dates must be real ISO calendar dates', () => {
    expect(
      createOccupancy(
        { ...scope, id: id(1) },
        { memberId: id(5), type: 'owner', startDate: '2026-03-01', endDate: '2026-03-01', isPrimary: false },
      ).ok,
    ).toBe(false);
    expect(
      createOccupancy(
        { ...scope, id: id(1) },
        { memberId: id(5), type: 'owner', startDate: '2026-02-30', endDate: null, isPrimary: false },
      ).ok,
    ).toBe(false);
  });

  it('MEM-02: a family member cannot be the primary billing contact', () => {
    expect(
      createOccupancy(
        { ...scope, id: id(1) },
        { memberId: id(5), type: 'family', startDate: '2026-03-01', endDate: null, isPrimary: true },
      ).ok,
    ).toBe(false);
  });

  it('MEM-02: active on a date means start ≤ date < end (half-open)', () => {
    const o = occ(1, id(5), { startDate: '2026-01-01', endDate: '2026-06-01' });
    expect(isActiveOn(o, '2026-01-01')).toBe(true);
    expect(isActiveOn(o, '2026-05-31')).toBe(true);
    expect(isActiveOn(o, '2026-06-01')).toBe(false);
    expect(isActiveOn(occ(2, id(6)), '2030-01-01')).toBe(true);
  });
});

describe('MEM-06 move-out', () => {
  it('MEM-06: move-out ends an occupancy on a date and keeps the history row', () => {
    const r = endOccupancy(occ(1, id(5)), '2026-07-01');
    expect(r.ok && r.value.endDate).toBe('2026-07-01');
  });

  it('MEM-06: move-out before the start date is rejected', () => {
    expect(endOccupancy(occ(1, id(5)), '2025-12-31').ok).toBe(false);
  });

  it('MEM-06: an already-ended occupancy cannot be ended again', () => {
    expect(endOccupancy(occ(1, id(5), { endDate: '2026-02-01' }), '2026-03-01').ok).toBe(false);
  });

  it('MEM-06: a primary occupancy ended by move-out stops being primary from that date and keeps its flag as history', () => {
    const r = endOccupancy(occ(1, id(5), { isPrimary: true }), '2026-07-01');
    expect(r.ok && r.value.isPrimary).toBe(true);
    expect(r.ok && isActiveOn(r.value, '2026-06-30')).toBe(true);
    expect(r.ok && isActiveOn(r.value, '2026-07-01')).toBe(false);
  });
});

describe('MEM-03 exactly one primary billing contact per unit', () => {
  it('MEM-03: two primaries with overlapping periods on one unit are rejected', () => {
    const a = occ(1, id(5), { isPrimary: true, endDate: null });
    const b = occ(2, id(6), { isPrimary: true, startDate: '2026-06-01', endDate: null });
    expect(assertSinglePrimaryPerUnit([a, b]).ok).toBe(false);
  });

  it('MEM-03: primaries whose periods touch (end = next start) do not overlap', () => {
    const a = occ(1, id(5), { isPrimary: true, endDate: '2026-06-01' });
    const b = occ(2, id(6), { isPrimary: true, startDate: '2026-06-01', endDate: null });
    expect(assertSinglePrimaryPerUnit([a, b]).ok).toBe(true);
  });

  it('MEM-03: an open-ended primary and a later primary that starts the same day count as overlap', () => {
    const a = occ(1, id(5), { isPrimary: true, endDate: null });
    const b = occ(2, id(6), { isPrimary: true, startDate: '2026-01-01', endDate: '2026-01-02' });
    expect(assertSinglePrimaryPerUnit([a, b]).ok).toBe(false);
  });

  it('MEM-03: primaries on different units never conflict', () => {
    const a = occ(1, id(5), { isPrimary: true });
    const b = { ...occ(2, id(6), { isPrimary: true }), unitId: id(11) };
    expect(assertSinglePrimaryPerUnit([a, b]).ok).toBe(true);
  });

  it('MEM-03: changing primary closes the previous primary at the effective date and opens the new one', () => {
    const current = occ(1, id(5), { isPrimary: true });
    const r = changePrimaryContact([current], {
      scope,
      targetOccupancyId: null,
      newPrimaryMemberId: id(6),
      effectiveDate: '2026-04-01',
      newId: id(50),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const closed = r.value.find((o) => o.id === current.id);
    const opened = r.value.find((o) => o.id === id(50));
    expect(closed?.endDate).toBe('2026-04-01');
    expect(closed?.isPrimary).toBe(true); // history: this member was the primary until the effective date
    expect(opened).toMatchObject({ memberId: id(6), isPrimary: true, startDate: '2026-04-01', endDate: null });
    expect(assertSinglePrimaryPerUnit(r.value).ok).toBe(true);
  });

  it('MEM-03: the effective date must be after the current primary started (edge date)', () => {
    const current = occ(1, id(5), { isPrimary: true, startDate: '2026-04-01' });
    const r = changePrimaryContact([current], {
      scope,
      targetOccupancyId: null,
      newPrimaryMemberId: id(6),
      effectiveDate: '2026-04-01',
      newId: id(50),
    });
    expect(r.ok).toBe(false);
  });

  it('MEM-03: the first primary on a unit needs no previous primary to close', () => {
    const r = changePrimaryContact([], {
      scope,
      targetOccupancyId: null,
      newPrimaryMemberId: id(6),
      effectiveDate: '2026-04-01',
      newId: id(50),
    });
    expect(r.ok && r.value.length).toBe(1);
  });

  it('MEM-03: a previous primary that ended before the change date is left untouched', () => {
    const past = occ(1, id(5), { isPrimary: true, startDate: '2025-01-01', endDate: '2026-01-01' });
    const r = changePrimaryContact([past], {
      scope,
      targetOccupancyId: null,
      newPrimaryMemberId: id(6),
      effectiveDate: '2026-04-01',
      newId: id(50),
    });
    expect(r.ok && r.value.find((o) => o.id === past.id)).toEqual(past);
  });

  it('MEM-03: promoting an existing occupancy splits it so history keeps who was primary when', () => {
    const existing = occ(1, id(5), { startDate: '2026-01-01', endDate: null });
    const r = changePrimaryContact([existing], {
      scope,
      targetOccupancyId: existing.id,
      newPrimaryMemberId: existing.memberId,
      effectiveDate: '2026-04-01',
      newId: id(50),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const head = r.value.find((o) => o.id === existing.id);
    const tail = r.value.find((o) => o.id === id(50));
    expect(head).toMatchObject({ isPrimary: false, endDate: '2026-04-01' });
    expect(tail).toMatchObject({ isPrimary: true, startDate: '2026-04-01', endDate: null });
    expect(assertSinglePrimaryPerUnit(r.value).ok).toBe(true);
  });

  it('MEM-03: the new primary must be active on the effective date', () => {
    const existing = occ(1, id(5), { startDate: '2026-01-01', endDate: '2026-02-01' });
    const r = changePrimaryContact([existing], {
      scope,
      targetOccupancyId: existing.id,
      newPrimaryMemberId: existing.memberId,
      effectiveDate: '2026-04-01',
      newId: id(50),
    });
    expect(r.ok).toBe(false);
  });

  it('MEM-03: a family occupancy cannot be promoted to primary', () => {
    const fam = occ(1, id(5), { type: 'family' });
    const r = changePrimaryContact([fam], {
      scope,
      targetOccupancyId: fam.id,
      newPrimaryMemberId: fam.memberId,
      effectiveDate: '2026-04-01',
      newId: id(50),
    });
    expect(r.ok).toBe(false);
  });
});
