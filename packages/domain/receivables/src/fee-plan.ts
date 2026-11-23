import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { divideHalfUp } from '@propsquare/shared-kernel';
import { CYCLES, type Cycle } from './billing-settings';
import { type AreaUom, MAX_MONEY_PAISE } from './invoice-amounts';

/**
 * BIL-02 fee plans (pure). A plan is a set of charge lines billed on a cycle. Each line is a fixed amount, a rate per unit
 * area (paise per area unit; area is integer hundredths and the line names its unit of measure), or an amount for one unit
 * type. Every amount is a bigint of paise (BR-MNY-01); a JavaScript number is refused, never coerced.
 */
export type PlanLineInput =
  | { readonly kind: 'fixed'; readonly chargeHeadId: string; readonly amountMinor: bigint }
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

/** An exception of the line calculation: the stable code a preview reports (never a zero charge). */
export const LINE_EXCEPTIONS = ['NO_AREA', 'UNIT_OF_MEASURE_MISMATCH', 'UNIT_TYPE_MISMATCH'] as const;
export type LineException = (typeof LINE_EXCEPTIONS)[number];

const MAX_LINES = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AREA_UOMS: readonly string[] = ['sqft', 'sqm'];

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

function money(field: string, value: unknown): Result<bigint, DomainError> {
  if (typeof value !== 'bigint') return err(invalid(field, 'must be a whole number of paise'));
  if (value < 0n) return err(invalid(field, 'must not be negative'));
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
  const chargeHeadId = r['chargeHeadId'];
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
      return ok({ kind: 'per_unit_type', chargeHeadId, unitTypeId: r['unitTypeId'], amountMinor: amount.value });
    }
    default:
      return err(invalid(at('kind'), 'must be fixed, per_area or per_unit_type'));
  }
}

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
  for (const [i, raw] of input.lines.entries()) {
    const parsed = line(raw, i);
    if (!parsed.ok) return parsed;
    lines.push(parsed.value);
  }
  return ok({ name, cycle: input.cycle as Cycle, lines });
}

/**
 * BIL-02 (pure): the amount of one line for one unit. A fixed line is its amount for every unit. A per-area line is
 * divideHalfUp(rate x area in hundredths, 100); a unit with no area, or an area in another unit of measure, is an
 * exception, never a zero charge. A per-unit-type line prices only its own unit type.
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
      return ok(divideHalfUp(line.ratePerUnitMinor * unit.areaX100, 100n));
    }
  }
}

/** OQ-63: the property cycle is authoritative. A plan on another cycle may be stored; it reports the mismatch. */
export const cycleMatchesProperty = (planCycle: Cycle, propertyCycle: Cycle): boolean => planCycle === propertyCycle;
