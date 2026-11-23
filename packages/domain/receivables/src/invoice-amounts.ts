import {
  addDays,
  divideHalfUp,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { ReceivablesErrorCodes } from './errors';

/**
 * Invoice amounts (BR-MNY-01, BR-MNY-02, BIL-02, BIL-07, OQ-70). Money is bigint paise; rates are basis points. Pure:
 * no I/O, no clock. Every function that takes money refuses a JavaScript number, so nothing is rounded by accident.
 */

export type { AreaUom } from './area';
import { perAreaAmount, type AreaUom } from './area';

const BASIS_POINTS_MAX = 10_000n;

/**
 * BR-MNY-01: the largest amount, total or balance in paise. It is 2^53-1, the largest integer JSON states exactly, so
 * the API never rounds money silently. A posting that would pass it is refused with AMOUNT_OUT_OF_RANGE.
 */
export const MAX_MONEY_PAISE = 9_007_199_254_740_991n;

const outOfRange = (field: string): DomainError =>
  domainError(
    ReceivablesErrorCodes.AMOUNT_OUT_OF_RANGE,
    'The amount is beyond the largest accepted value (BR-MNY-01)',
    [{ field, message: 'must not exceed 2^53-1 paise' }],
  );

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

function assertMoney(name: string, value: unknown): bigint {
  if (typeof value !== 'bigint') throw new TypeError(`${name} must be a bigint of paise (BR-MNY-01)`);
  return value;
}

/**
 * BR-MNY-02 / OQ-70: the tax of one line, rounded half-up to the paisa at the full rate. The component split is
 * CGST = floor(tax / 2) and SGST = the remainder, so no paisa is lost. Supplies are intra-state at the property.
 */
export function lineTax(
  amountMinor: bigint,
  taxRateBp: bigint,
): { taxMinor: bigint; cgstMinor: bigint; sgstMinor: bigint } {
  assertMoney('amountMinor', amountMinor);
  assertMoney('taxRateBp', taxRateBp);
  if (amountMinor < 0n || taxRateBp < 0n) throw new RangeError('amount and rate must not be negative');
  const taxMinor = divideHalfUp(amountMinor * taxRateBp, BASIS_POINTS_MAX);
  const cgstMinor = taxMinor / 2n;
  return { taxMinor, cgstMinor, sgstMinor: taxMinor - cgstMinor };
}

/**
 * BR-MNY-02: when round-off is enabled, the amount that brings the payable amount to the nearest whole rupee (half-up),
 * positive or negative. It is a separate line and carries no tax. Disabled gives zero, and no line is written.
 */
export function roundOffTo(amountMinor: bigint, enabled: boolean): bigint {
  assertMoney('amountMinor', amountMinor);
  if (!enabled) return 0n;
  return divideHalfUp(amountMinor, 100n) * 100n - amountMinor;
}

export interface TaxableLine {
  readonly amountMinor: bigint;
  readonly taxRateBp: bigint;
}

export interface ComputedLine extends TaxableLine {
  readonly taxMinor: bigint;
  readonly cgstMinor: bigint;
  readonly sgstMinor: bigint;
}

export interface InvoiceTotals {
  readonly lines: readonly ComputedLine[];
  readonly subtotalMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
}

/**
 * BR-MNY-02: each line is taxed and rounded on its own; the tax is the sum of the rounded lines; the total is subtotal +
 * tax + round-off. A line of zero or less and a total of zero or less are refused (OQ-72: never a zero-total invoice).
 * The previous balance is not an input: it is never part of the invoice total (BR-MNY-04, see previousBalanceSummary).
 */
export function invoiceTotals(
  lines: readonly TaxableLine[],
  roundOffEnabled: boolean,
): Result<InvoiceTotals, DomainError> {
  if (lines.length === 0) return err(invalid('lines', 'an invoice needs at least one line'));
  const computed: ComputedLine[] = [];
  for (const line of lines) {
    assertMoney('amountMinor', line.amountMinor);
    assertMoney('taxRateBp', line.taxRateBp);
    if (line.amountMinor <= 0n) return err(invalid('amountMinor', 'must be greater than zero'));
    if (line.amountMinor > MAX_MONEY_PAISE) return err(outOfRange('amountMinor'));
    if (line.taxRateBp < 0n || line.taxRateBp > BASIS_POINTS_MAX)
      return err(invalid('taxRateBp', 'must be from 0 to 10000 basis points'));
    computed.push({
      amountMinor: line.amountMinor,
      taxRateBp: line.taxRateBp,
      ...lineTax(line.amountMinor, line.taxRateBp),
    });
  }
  const subtotalMinor = computed.reduce((sum, l) => sum + l.amountMinor, 0n);
  const taxMinor = computed.reduce((sum, l) => sum + l.taxMinor, 0n);
  if (subtotalMinor > MAX_MONEY_PAISE || taxMinor > MAX_MONEY_PAISE) return err(outOfRange('subtotal'));
  const roundOffMinor = roundOffTo(subtotalMinor + taxMinor, roundOffEnabled);
  const totalMinor = subtotalMinor + taxMinor + roundOffMinor;
  if (totalMinor > MAX_MONEY_PAISE) return err(outOfRange('total'));
  if (totalMinor <= 0n) return err(invalid('total', 'must be greater than zero (OQ-72)'));
  return ok({ lines: computed, subtotalMinor, taxMinor, roundOffMinor, totalMinor });
}

/**
 * BIL-02 (pure): the amount of a line priced per unit area. Area is integer hundredths of a unit; the amount is
 * divideHalfUp(rate x area, 100). A missing area, a missing unit of measure or a unit other than the rate's is an
 * exception, never a zero charge.
 */
export function lineAmountForArea(input: {
  readonly ratePerUnitMinor: bigint;
  readonly areaX100: bigint | null;
  readonly areaUom: AreaUom | null;
  readonly rateUom: AreaUom;
}): Result<bigint, DomainError> {
  const rate = assertMoney('ratePerUnitMinor', input.ratePerUnitMinor);
  if (input.areaX100 === null || input.areaUom === null) return err(invalid('area', 'the unit has no area to price'));
  if (input.areaUom !== input.rateUom) return err(invalid('areaUom', 'the area and the rate use different units'));
  if (rate < 0n) return err(invalid('ratePerUnitMinor', 'must not be negative'));
  return perAreaAmount(rate, assertMoney('areaX100', input.areaX100));
}

/** BIL-07 / OQ-66: the due date is the issue date plus the property's offset in days (OQ-81: 0 to 90). */
export function dueDateFor(issueDate: LocalDate, offsetDays: number): LocalDate {
  if (!Number.isInteger(offsetDays) || offsetDays < 0 || offsetDays > 90)
    throw new RangeError('the due offset is a whole number of days from 0 to 90 (OQ-81)');
  return addDays(issueDate, offsetDays);
}

/**
 * BR-MNY-04 / BIL-07: the previous balance is shown apart from the invoice. The invoice total is unchanged; the account
 * due is the previous balance plus the total, and only that summary adds them together.
 */
export function previousBalanceSummary(
  totals: Pick<InvoiceTotals, 'totalMinor'>,
  previousBalanceMinor: bigint,
): { invoiceTotalMinor: bigint; previousBalanceMinor: bigint; accountDueMinor: bigint } {
  assertMoney('previousBalanceMinor', previousBalanceMinor);
  if (previousBalanceMinor < 0n) throw new RangeError('dues are never negative (BR-MNY-04)');
  return {
    invoiceTotalMinor: totals.totalMinor,
    previousBalanceMinor,
    accountDueMinor: previousBalanceMinor + totals.totalMinor,
  };
}
