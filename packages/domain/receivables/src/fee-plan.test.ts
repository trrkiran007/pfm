import { describe, expect, it } from 'vitest';
import { cycleMatchesProperty, feePlanValues, lineAmount, type PlanLineInput } from './fee-plan';

const HEAD = '0190f0a0-0000-7000-8000-000000000001';
const TYPE_A = '0190f0a0-0000-7000-8000-00000000000a';
const TYPE_B = '0190f0a0-0000-7000-8000-00000000000b';

const fixed = (amountMinor: bigint): PlanLineInput => ({ kind: 'fixed', chargeHeadId: HEAD, amountMinor });
const perArea = (ratePerUnitMinor: bigint, rateUom: 'sqft' | 'sqm' = 'sqft'): PlanLineInput => ({
  kind: 'per_area',
  chargeHeadId: HEAD,
  ratePerUnitMinor,
  rateUom,
});
const perType = (unitTypeId: string, amountMinor: bigint): PlanLineInput => ({
  kind: 'per_unit_type',
  chargeHeadId: HEAD,
  unitTypeId,
  amountMinor,
});

describe('BIL-02 fee plan values', () => {
  it('BIL-02: a plan with a fixed, a per-area and a per-unit-type line is accepted', () => {
    const r = feePlanValues({
      name: 'Standard',
      cycle: 'monthly',
      lines: [fixed(50000n), perArea(350n), perType(TYPE_A, 120000n)],
    });
    expect(r.ok).toBe(true);
  });

  it('BIL-02: a plan needs at least one line and at most 50', () => {
    expect(feePlanValues({ name: 'Empty', cycle: 'monthly', lines: [] }).ok).toBe(false);
    const many = Array.from({ length: 51 }, () => fixed(1n));
    expect(feePlanValues({ name: 'Many', cycle: 'monthly', lines: many }).ok).toBe(false);
  });

  it('BIL-02 / BR-MNY-01: an amount is a bigint of paise; a JavaScript number is refused, never coerced', () => {
    const r = feePlanValues({ name: 'Num', cycle: 'monthly', lines: [fixed(50000 as unknown as bigint)] });
    expect(r.ok).toBe(false);
  });

  it('BIL-02: a negative amount or rate is refused', () => {
    expect(feePlanValues({ name: 'Neg', cycle: 'monthly', lines: [fixed(-1n)] }).ok).toBe(false);
    expect(feePlanValues({ name: 'Neg', cycle: 'monthly', lines: [perArea(-1n)] }).ok).toBe(false);
  });

  it('BR-MNY-01: an amount above 2^53-1 paise is AMOUNT_OUT_OF_RANGE', () => {
    const r = feePlanValues({ name: 'Big', cycle: 'monthly', lines: [fixed(9_007_199_254_740_992n)] });
    expect(r.ok === false && r.error.code).toBe('AMOUNT_OUT_OF_RANGE');
  });

  it('BIL-02: a per-area line names its unit of measure, sqft or sqm only', () => {
    expect(feePlanValues({ name: 'Uom', cycle: 'monthly', lines: [perArea(10n, 'sqm')] }).ok).toBe(true);
    expect(feePlanValues({ name: 'Uom', cycle: 'monthly', lines: [perArea(10n, 'acre' as 'sqft')] }).ok).toBe(false);
  });

  it('BIL-02: a cycle must be one of the four billing cycles', () => {
    expect(feePlanValues({ name: 'Weekly', cycle: 'weekly' as 'monthly', lines: [fixed(1n)] }).ok).toBe(false);
  });
});

describe('BIL-02 line amounts (BR-MNY-02 rate x area, unit-type amounts, exceptions)', () => {
  const unit = (areaX100: bigint | null, areaUom: 'sqft' | 'sqm' | null, unitTypeId = TYPE_A) => ({
    unitTypeId,
    areaX100,
    areaUom,
  });

  it('BIL-02: a fixed line is its amount for any unit, including one with no area', () => {
    expect(lineAmount(fixed(50000n), unit(null, null))).toEqual({ ok: true, value: 50000n });
  });

  it.each([
    // [rate paise per sqft, area in hundredths, expected paise, why]
    [350n, 123450n, 432075n, 'exact: 350 x 1234.50 / 100'],
    [3n, 123457n, 3704n, 'odd hundredths: 3 x 1234.57 = 3703.71 rounds half-up to 3704'],
    [50n, 1n, 1n, 'half a paisa rounds up: 50 x 0.01 / 100 = 0.5 gives 1'],
    [49n, 1n, 0n, 'under half a paisa rounds down: 49 x 0.01 / 100 = 0.49 gives 0'],
    [0n, 123450n, 0n, 'a zero rate is a zero amount, not an exception'],
  ])('BIL-02 / BR-MNY-02: rate %s with area %s hundredths gives %s paise (%s)', (rate, areaX100, expected) => {
    expect(lineAmount(perArea(rate), unit(areaX100, 'sqft'))).toEqual({ ok: true, value: expected });
  });

  it('BIL-02: an area line for a unit with no area is an exception NO_AREA, never a zero charge', () => {
    const r = lineAmount(perArea(350n), unit(null, null));
    expect(r.ok === false && r.error.code).toBe('NO_AREA');
    expect(lineAmount(perArea(350n), unit(123450n, null)).ok === false).toBe(true);
  });

  it('BIL-02: an area line whose unit of measure differs from the unit is an exception', () => {
    const r = lineAmount(perArea(350n, 'sqm'), unit(123450n, 'sqft'));
    expect(r.ok === false && r.error.code).toBe('UNIT_OF_MEASURE_MISMATCH');
  });

  it('BIL-02: a per-unit-type line prices only its own unit type', () => {
    expect(lineAmount(perType(TYPE_A, 120000n), unit(null, null, TYPE_A))).toEqual({ ok: true, value: 120000n });
    const r = lineAmount(perType(TYPE_A, 120000n), unit(null, null, TYPE_B));
    expect(r.ok === false && r.error.code).toBe('UNIT_TYPE_MISMATCH');
  });
});

describe('OQ-63 a plan cycle must match the property cycle (the stored plan reports a mismatch)', () => {
  it('OQ-63: the same cycle matches; a different cycle does not', () => {
    expect(cycleMatchesProperty('monthly', 'monthly')).toBe(true);
    expect(cycleMatchesProperty('monthly', 'yearly')).toBe(false);
    expect(cycleMatchesProperty('half_yearly', 'quarterly')).toBe(false);
  });
});
