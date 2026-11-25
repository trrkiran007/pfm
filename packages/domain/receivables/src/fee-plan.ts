import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { CYCLES, type Cycle } from './billing-settings';
import { type AreaUom, perAreaAmount } from './area';
import { MAX_MONEY_PAISE } from './invoice-amounts';

/**
 * BIL-02 fee plans (pure). A plan is a set of charge lines billed on a cycle. Each line is a fixed amount, a rate per unit
 * area (paise per area unit; area is integer hundredths and the line names its unit of measure), or an amount for one unit
 * type. Every amount is a bigint of paise (BR-MNY-01); a JavaScript number is refused, never coerced. An amount or rate is
 * above zero (M3).
 */
export type PlanLineInput =
  | { readonly kind: 'fixed'; readonly chargeHeadId: string; readonly amountMinor: bigint; readonly label?: string }
  | {
      readonly kind: 'per_area';
      readonly chargeHeadId: string;
      readonly ratePerUnitMinor: bigint;
      readonly rateUom: AreaUom;
    }
  | {
      readonly kind: 'per_unit_type';
      readonly chargeHeadId: string;
      readonly unitTypeId: string;
      readonly amountMinor: bigint;
    };

export interface FeePlanInput {
  readonly name: unknown;
  readonly cycle: unknown;
  readonly lines: unknown;
}

export interface FeePlanValues {
  readonly name: string;
  readonly cycle: Cycle;
  readonly lines: readonly PlanLineInput[];
}

/** The unit facts a line is priced from (BR-BIL-02 resolution is separate; see resolution.ts). */
export interface PlanUnit {
  readonly unitTypeId: string;
  /** Area in hundredths of the unit of measure, or null when the unit has no area. */
  readonly areaX100: bigint | null;
  readonly areaUom: AreaUom | null;
}

/** Who the plan prices: a unit (every line applies to its type) or a member (only fixed lines need no unit). */
export type PlanSubject = { readonly kind: 'unit'; readonly unit: PlanUnit } | { readonly kind: 'member' };

/** An exception of the line calculation: the stable code a preview reports (never a zero charge). */
export const LINE_EXCEPTIONS = ['NO_AREA', 'UNIT_OF_MEASURE_MISMATCH', 'UNIT_TYPE_MISMATCH'] as const;
export type LineException = (typeof LINE_EXCEPTIONS)[number];

const MAX_LINES = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AREA_UOMS: readonly string[] = ['sqft', 'sqm'];

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

/** A paise amount or rate: a bigint, above zero, at most 2^53-1 (M3, BR-MNY-01). */
function money(field: string, value: unknown): Result<bigint, DomainError> {
  if (typeof value !== 'bigint') return err(invalid(field, 'must be a whole number of paise'));
  if (value <= 0n) return err(invalid(field, 'must be greater than zero'));
  if (value > MAX_MONEY_PAISE)
    return err(
      domainError('AMOUNT_OUT_OF_RANGE', 'The amount is beyond the largest accepted value (BR-MNY-01)', [{ field }]),
    );
  return ok(value);
}

function line(raw: unknown, index: number): Result<PlanLineInput, DomainError> {
  const at = (field: string) => `lines[${index}].${field}`;
  if (typeof raw !== 'object' || raw === null) return err(invalid(`lines[${index}]`, 'must be an object'));
  const r = raw as Record<string, unknown>;
  if (typeof r['chargeHeadId'] !== 'string' || !UUID.test(r['chargeHeadId']))
    return err(invalid(at('chargeHeadId'), 'must name a charge head'));
  const chargeHeadId = r['chargeHeadId'].toLowerCase();
  switch (r['kind']) {
    case 'fixed': {
      const amount = money(at('amountMinor'), r['amountMinor']);
      return amount.ok ? ok({ kind: 'fixed', chargeHeadId, amountMinor: amount.value }) : amount;
    }
    case 'per_area': {
      const rate = money(at('ratePerUnitMinor'), r['ratePerUnitMinor']);
      if (!rate.ok) return rate;
      if (typeof r['rateUom'] !== 'string' || !AREA_UOMS.includes(r['rateUom']))
        return err(invalid(at('rateUom'), 'must be sqft or sqm'));
      return ok({ kind: 'per_area', chargeHeadId, ratePerUnitMinor: rate.value, rateUom: r['rateUom'] as AreaUom });
    }
    case 'per_unit_type': {
      const amount = money(at('amountMinor'), r['amountMinor']);
      if (!amount.ok) return amount;
      if (typeof r['unitTypeId'] !== 'string' || !UUID.test(r['unitTypeId']))
        return err(invalid(at('unitTypeId'), 'must name a unit type'));
      return ok({
        kind: 'per_unit_type',
        chargeHeadId,
        unitTypeId: r['unitTypeId'].toLowerCase(),
        amountMinor: amount.value,
      });
    }
    default:
      return err(invalid(at('kind'), 'must be fixed, per_area or per_unit_type'));
  }
}

/** M2: one live line per charge head and kind: fixed once; per-area once per unit of measure; per-unit-type once per type. */
const lineKey = (l: PlanLineInput): string => {
  switch (l.kind) {
    case 'fixed':
      return `fixed:${l.chargeHeadId}`;
    case 'per_area':
      return `area:${l.chargeHeadId}:${l.rateUom}`;
    case 'per_unit_type':
      return `type:${l.chargeHeadId}:${l.unitTypeId}`;
  }
};

export function feePlanValues(input: FeePlanInput): Result<FeePlanValues, DomainError> {
  if (typeof input.name !== 'string') return err(invalid('name', 'must be text'));
  const name = input.name.trim();
  if (name.length < 1 || name.length > 100 || name.includes('\u0000'))
    return err(invalid('name', 'must be 1 to 100 characters'));
  if (typeof input.cycle !== 'string' || !(CYCLES as readonly string[]).includes(input.cycle))
    return err(invalid('cycle', 'must be monthly, quarterly, half_yearly or yearly'));
  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > MAX_LINES)
    return err(invalid('lines', `a plan has 1 to ${MAX_LINES} lines`));
  const lines: PlanLineInput[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of input.lines.entries()) {
    const parsed = line(raw, i);
    if (!parsed.ok) return parsed;
    const key = lineKey(parsed.value);
    if (seen.has(key))
      return err(
        invalid(
          `lines[${i}]`,
          'a plan has one live line per charge head and kind (and per unit type or unit of measure)',
        ),
      );
    seen.add(key);
    lines.push(parsed.value);
  }
  return ok({ name, cycle: input.cycle as Cycle, lines });
}

/**
 * BIL-02 (pure): the amount of one line for one unit. A fixed line is its amount for every unit. A per-area line is the
 * one per-area amount (area.ts); a unit with no area, or an area in another unit of measure, is an exception, never a
 * zero charge. A per-unit-type line prices only its own unit type (UNIT_TYPE_MISMATCH for another; see planAmounts).
 */
export function lineAmount(line: PlanLineInput, unit: PlanUnit): Result<bigint, DomainError> {
  switch (line.kind) {
    case 'fixed':
      return ok(line.amountMinor);
    case 'per_unit_type':
      return line.unitTypeId === unit.unitTypeId
        ? ok(line.amountMinor)
        : err(domainError('UNIT_TYPE_MISMATCH', 'The line prices another unit type'));
    case 'per_area': {
      if (unit.areaX100 === null || unit.areaUom === null)
        return err(domainError('NO_AREA', 'The unit has no area to price'));
      if (unit.areaUom !== line.rateUom)
        return err(domainError('UNIT_OF_MEASURE_MISMATCH', 'The unit area and the rate use different units'));
      return perAreaAmount(line.ratePerUnitMinor, unit.areaX100);
    }
  }
}

export interface PlanAmounts {
  /** The lines that price, by their index in the plan, with their amounts. */
  readonly lines: readonly { readonly index: number; readonly amountMinor: bigint }[];
  /** Non-blocking: a line whose computed amount is zero is omitted and reported (M3), so a preview can show it. */
  readonly warnings: readonly { readonly code: 'LINE_AMOUNT_ZERO'; readonly index: number }[];
}

/**
 * M2 / M3 / m5 (pure): the lines of a plan for one subject. A per-unit-type line of another type is not applicable (it is
 * skipped); a plan with no applicable line for the unit is NO_APPLICABLE_LINE. A zero computed amount is omitted with a
 * LINE_AMOUNT_ZERO warning. A member is priced by fixed lines only; a per-area or per-unit-type line needs a unit
 * (LINE_NEEDS_UNIT, the whole plan is an exception for the member).
 */
export function planAmounts(lines: readonly PlanLineInput[], subject: PlanSubject): Result<PlanAmounts, DomainError> {
  const priced: { index: number; amountMinor: bigint }[] = [];
  const warnings: { code: 'LINE_AMOUNT_ZERO'; index: number }[] = [];
  let applicable = 0;
  for (const [index, l] of lines.entries()) {
    if (subject.kind === 'member') {
      if (l.kind !== 'fixed')
        return err(
          domainError('LINE_NEEDS_UNIT', 'A per-area or per-unit-type line needs a unit to price', [{ index }]),
        );
      applicable++;
      if (l.amountMinor === 0n) warnings.push({ code: 'LINE_AMOUNT_ZERO', index });
      else priced.push({ index, amountMinor: l.amountMinor });
      continue;
    }
    const r = lineAmount(l, subject.unit);
    if (!r.ok) {
      if (r.error.code === 'UNIT_TYPE_MISMATCH') continue;
      return err(r.error);
    }
    applicable++;
    if (r.value === 0n) warnings.push({ code: 'LINE_AMOUNT_ZERO', index });
    else priced.push({ index, amountMinor: r.value });
  }
  if (applicable === 0) return err(domainError('NO_APPLICABLE_LINE', 'No line of the plan applies to this unit'));
  return ok({ lines: priced, warnings });
}

/** OQ-63: the property cycle is authoritative. A plan on another cycle may be stored; it reports the mismatch. */
export const cycleMatchesProperty = (planCycle: Cycle, propertyCycle: Cycle): boolean => planCycle === propertyCycle;
