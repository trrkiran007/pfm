import { describe, expect, it } from 'vitest';
import { createAllotment, releaseAllotment, swapAllotments, type Allotment } from './allotment';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const AT = new Date('2026-04-01T10:00:00.000Z');
const LATER = new Date('2026-05-01T10:00:00.000Z');
let nextId = 700;
const ctx = { newId: () => id(nextId++), tenantId: id(900), propertyId: id(901) };

const active = (n: number, space: number, flat: number): Allotment => ({
  id: id(n),
  tenantId: id(900),
  propertyId: id(901),
  spaceUnitId: id(space),
  unitId: id(flat),
  drawRunId: null,
  source: 'manual',
  reason: null,
  allottedAt: AT,
  releasedAt: null,
  releaseReason: null,
  version: 1,
});

describe('PRK-05 manual allotment, one space at a time', () => {
  it('PRK-05: creates an active allotment with the time it was made', () => {
    const r = createAllotment(ctx, { spaceUnitId: id(10), unitId: id(20), source: 'manual', reason: null }, AT);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.releasedAt).toBe(null);
    expect(r.value.allottedAt).toBe(AT);
  });

  it('PRK-05: space and flat ids are required', () => {
    expect(createAllotment(ctx, { spaceUnitId: '', unitId: id(20), source: 'manual', reason: null }, AT).ok).toBe(
      false,
    );
  });
});

describe('PRK-08 release, swap and transfer need a reason and are logged', () => {
  it('PRK-08: releasing requires a reason and sets the release time', () => {
    const a = active(1, 10, 20);
    expect(releaseAllotment(a, '  ', LATER).ok).toBe(false);
    const r = releaseAllotment(a, 'Flat sold to new owner', LATER);
    expect(r.ok && r.value.releasedAt).toBe(LATER);
    expect(r.ok && r.value.releaseReason).toBe('Flat sold to new owner');
  });

  it('PRK-08: a released allotment cannot be released again', () => {
    const r = releaseAllotment({ ...active(1, 10, 20), releasedAt: LATER }, 'again', LATER);
    expect(r.ok).toBe(false);
  });

  it('PRK-08: a swap exchanges two active allotments between flats with a reason', () => {
    const r = swapAllotments(ctx, active(1, 10, 20), active(2, 11, 21), 'Owners agreed to swap', LATER);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [oldA, oldB, newA, newB] = r.value;
    expect(oldA.releasedAt).toBe(LATER);
    expect(oldB.releasedAt).toBe(LATER);
    expect(newA.spaceUnitId).toBe(id(10));
    expect(newA.unitId).toBe(id(21));
    expect(newB.spaceUnitId).toBe(id(11));
    expect(newB.unitId).toBe(id(20));
    expect(newA.source).toBe('swap');
  });

  it('PRK-08: a swap needs a reason and two active allotments', () => {
    expect(swapAllotments(ctx, active(1, 10, 20), active(2, 11, 21), '', LATER).ok).toBe(false);
    const released = { ...active(2, 11, 21), releasedAt: AT };
    expect(swapAllotments(ctx, active(1, 10, 20), released, 'x', LATER).ok).toBe(false);
  });

  it('PRK-08: a swap of an allotment with itself is rejected', () => {
    expect(swapAllotments(ctx, active(1, 10, 20), active(1, 10, 20), 'x', LATER).ok).toBe(false);
  });
});
