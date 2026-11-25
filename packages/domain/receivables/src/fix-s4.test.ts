import { describe, expect, it } from 'vitest';
import { perAreaAmount } from './area';
import { chargeHeadValues } from './charge-head';
import { feePlanValues, lineAmount, planAmounts, type PlanLineInput, type PlanSubject } from './fee-plan';
import { lineAmountForArea, MAX_MONEY_PAISE } from './invoice-amounts';
import { assignmentValues } from './assignment';

const HEAD = '0190f0a0-0000-7000-8000-000000000001';
const HEAD_B = '0190f0a0-0000-7000-8000-000000000002';
const TYPE_A = '0190f0a0-0000-7000-8000-00000000000a';
const TYPE_B = '0190f0a0-0000-7000-8000-00000000000b';
const PROPERTY = '0190f0a0-0000-7000-8000-0000000000aa';
const MAX = MAX_MONEY_PAISE;

const fixed = (amountMinor: bigint, chargeHeadId = HEAD): PlanLineInput => ({
  kind: 'fixed',
  chargeHeadId,
  amountMinor,
});
const perArea = (ratePerUnitMinor: bigint, rateUom: 'sqft' | 'sqm' = 'sqft', chargeHeadId = HEAD): PlanLineInput => ({
  kind: 'per_area',
  chargeHeadId,
  ratePerUnitMinor,
  rateUom,
});
const perType = (unitTypeId: string, amountMinor: bigint, chargeHeadId = HEAD): PlanLineInput => ({
  kind: 'per_unit_type',
  chargeHeadId,
  unitTypeId,
  amountMinor,
});
const unitOf = (
  unitTypeId: string,
  areaX100: bigint | null = null,
  areaUom: 'sqft' | 'sqm' | null = null,
): PlanSubject => ({
  kind: 'unit',
  unit: { unitTypeId, areaX100, areaUom },
});
const plan = (lines: unknown[]) => feePlanValues({ name: 'Plan', cycle: 'monthly', lines });

describe('M1 HSN/SAC is one rule with the invoice: 2 to 8 digits', () => {
  it.each([
    ['AB1234', false],
    ['12A4', false],
    ['1', false],
    ['12', true],
    ['12345678', true],
    ['123456789', false],
  ])('M1: HSN/SAC %j is accepted: %s', (hsnSac, accepted) => {
    expect(chargeHeadValues({ name: 'Head', taxRateBp: 0, hsnSac, ledgerCode: null, allocationPriority: 1 }).ok).toBe(
      accepted,
    );
  });
});

describe('M2 a per-unit-type line applies only to units of its type; a unit with no applicable line is an exception', () => {
  it('M2: a per-unit-type line of another type is skipped, not an exception; the fixed line still prices the unit', () => {
    const r = planAmounts([fixed(500n), perType(TYPE_A, 900n)], unitOf(TYPE_B));
    expect(r).toMatchObject({ ok: true, value: { lines: [{ index: 0, amountMinor: 500n }], warnings: [] } });
  });

  it('M2: the matching type prices its own line', () => {
    const r = planAmounts([perType(TYPE_A, 900n)], unitOf(TYPE_A));
    expect(r).toMatchObject({ ok: true, value: { lines: [{ index: 0, amountMinor: 900n }] } });
  });

  it('M2: a plan with no applicable line for the unit is NO_APPLICABLE_LINE', () => {
    const r = planAmounts([perType(TYPE_A, 900n)], unitOf(TYPE_B));
    expect(r.ok === false && r.error.code).toBe('NO_APPLICABLE_LINE');
  });

  it('M2: one live line per (plan, head) for fixed lines; per-area lines are one per unit of measure; per-unit-type lines one per type', () => {
    expect(plan([fixed(1n), fixed(2n)]).ok).toBe(false);
    expect(plan([perArea(10n, 'sqft'), perArea(10n, 'sqm')]).ok).toBe(true);
    expect(plan([perArea(10n, 'sqft'), perArea(20n, 'sqft')]).ok).toBe(false);
    expect(plan([perType(TYPE_A, 1n), perType(TYPE_B, 1n)]).ok).toBe(true);
    expect(plan([perType(TYPE_A, 1n), perType(TYPE_A, 2n)]).ok).toBe(false);
    expect(plan([fixed(1n, HEAD), fixed(1n, HEAD_B)]).ok).toBe(true);
  });
});

describe('M3 a plan amount or rate is greater than zero; a computed zero is omitted with a warning', () => {
  it('M3: a zero fixed amount and a zero rate are refused (400 VALIDATION_FAILED)', () => {
    expect(plan([fixed(0n)]).ok).toBe(false);
    expect(plan([perArea(0n)]).ok).toBe(false);
  });

  it('M3: a per-area line whose computed amount is zero is omitted from the lines and reported as LINE_AMOUNT_ZERO', () => {
    const r = planAmounts([fixed(500n), perArea(49n)], unitOf(TYPE_A, 1n, 'sqft'));
    expect(r).toMatchObject({
      ok: true,
      value: { lines: [{ index: 0, amountMinor: 500n }], warnings: [{ code: 'LINE_AMOUNT_ZERO', index: 1 }] },
    });
  });
});

describe('m4 one definition of the per-area amount (fee-plan lines and invoice lines share it)', () => {
  it.each([
    [350n, 123450n, 432075n],
    [3n, 123457n, 3704n],
    [50n, 1n, 1n],
    [49n, 1n, 0n],
  ])('m4: rate %s on area %s hundredths is %s paise, the same from both entry points', (rate, area, expected) => {
    expect(perAreaAmount(rate, area)).toEqual({ ok: true, value: expected });
    expect(lineAmountForArea({ ratePerUnitMinor: rate, areaX100: area, areaUom: 'sqft', rateUom: 'sqft' })).toEqual({
      ok: true,
      value: expected,
    });
  });

  it('m4: a negative area is refused', () => {
    expect(perAreaAmount(350n, -1n).ok).toBe(false);
  });
});

describe('m5 members: a fixed line prices a member; a per-area or per-unit-type line needs a unit', () => {
  const member: PlanSubject = { kind: 'member' };
  it('m5: a fixed line prices a member', () => {
    expect(planAmounts([fixed(500n)], member)).toMatchObject({
      ok: true,
      value: { lines: [{ index: 0, amountMinor: 500n }] },
    });
  });

  it('m5: a per-area or per-unit-type line for a member is LINE_NEEDS_UNIT', () => {
    const area = planAmounts([perArea(350n)], member);
    expect(area.ok === false && area.error.code).toBe('LINE_NEEDS_UNIT');
    const type = planAmounts([perType(TYPE_A, 900n)], member);
    expect(type.ok === false && type.error.code).toBe('LINE_NEEDS_UNIT');
  });
});

describe('probe: a line above 2^53-1 paise is AMOUNT_OUT_OF_RANGE at the line', () => {
  it('probe: a per-area amount that would pass 2^53-1 is refused by the line, not later', () => {
    const r = lineAmount(perArea(MAX), { unitTypeId: TYPE_A, areaX100: 20000n, areaUom: 'sqft' });
    expect(r.ok === false && r.error.code).toBe('AMOUNT_OUT_OF_RANGE');
    const p = planAmounts([perArea(MAX)], unitOf(TYPE_A, 20000n, 'sqft'));
    expect(p.ok === false && p.error.code).toBe('AMOUNT_OUT_OF_RANGE');
  });
});

describe('assignment targets: the property default is compared without case (C7)', () => {
  it('C7: the property id in upper case names the property default', () => {
    expect(assignmentValues({ targetType: 'property_members', targetId: PROPERTY.toUpperCase() }, PROPERTY).ok).toBe(
      true,
    );
  });
});
