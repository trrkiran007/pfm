import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { invoiceTotals, type ComputedLine, type TaxableLine } from './invoice-amounts';

/**
 * I6 slice 1 (AMN-04, BKG-02, BR-MNY-02, OQ-208, OQ-11): the charge of a booking as its booking invoice will carry it. The
 * fee is a line taxed at the charge head's rate; the deposit is a separate untaxed line (rate 0, it is not revenue); the
 * round-off is its own untaxed amount; the total is the sum of the rounded lines. The arithmetic is invoiceTotals, the one
 * definition of BR-MNY-02, so a quote and the invoice posted from it cannot differ. Pure: bigint paise, no I/O, no clock.
 */
export interface BookingChargeInput {
  readonly feeMinor: bigint;
  readonly depositMinor: bigint;
  /** The charge head's rate in basis points (0 to 10000). */
  readonly taxRateBp: bigint;
  readonly roundOffEnabled: boolean;
}

export interface BookingCharge {
  /** The fee line, or null when the fee is zero (no line is written). */
  readonly fee: ComputedLine | null;
  /** The untaxed deposit line, or null when there is no deposit. */
  readonly deposit: ComputedLine | null;
  readonly subtotalMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
}

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

function money(name: string, value: unknown): bigint {
  if (typeof value !== 'bigint') throw new TypeError(`${name} must be a bigint (BR-MNY-01)`);
  return value;
}

export function bookingCharge(input: BookingChargeInput): Result<BookingCharge, DomainError> {
  const fee = money('feeMinor', input.feeMinor);
  const deposit = money('depositMinor', input.depositMinor);
  const rate = money('taxRateBp', input.taxRateBp);
  if (fee < 0n) return err(invalid('feeMinor', 'must not be negative'));
  if (deposit < 0n) return err(invalid('depositMinor', 'must not be negative'));
  if (rate < 0n || rate > 10_000n) return err(invalid('taxRateBp', 'must be from 0 to 10000 basis points'));

  const lines: TaxableLine[] = [];
  if (fee > 0n) lines.push({ amountMinor: fee, taxRateBp: rate });
  if (deposit > 0n) lines.push({ amountMinor: deposit, taxRateBp: 0n });
  // A free booking has no invoice at all: a zero charge, not a refusal.
  if (lines.length === 0)
    return ok({ fee: null, deposit: null, subtotalMinor: 0n, taxMinor: 0n, roundOffMinor: 0n, totalMinor: 0n });

  const totals = invoiceTotals(lines, input.roundOffEnabled);
  if (!totals.ok) return totals;
  const [first, second] = totals.value.lines;
  return ok({
    fee: fee > 0n ? (first ?? null) : null,
    deposit: deposit > 0n ? ((fee > 0n ? second : first) ?? null) : null,
    subtotalMinor: totals.value.subtotalMinor,
    taxMinor: totals.value.taxMinor,
    roundOffMinor: totals.value.roundOffMinor,
    totalMinor: totals.value.totalMinor,
  });
}
