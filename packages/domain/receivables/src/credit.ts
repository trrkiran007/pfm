import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { ReceivablesErrorCodes } from './errors';
import type { InvoiceState } from './invoice-machine';

/**
 * Advance credit (BIL-12, OQ-62, OQ-71; ADR-0015). Pure: the posting engine and the reversal read the lots under the
 * account lock and pass them here; nothing else decides how credit is used.
 */

/** One advance lot with what it still holds: original amount less its net applications (never negative). */
export interface CreditLot {
  readonly id: string;
  /** The credit date, YYYY-MM-DD, in the property's day. */
  readonly creditOn: string;
  readonly remainingMinor: bigint;
}

/** One application of a lot to the invoice being posted. */
export interface CreditUse {
  readonly lotId: string;
  readonly amountMinor: bigint;
}

const invalid = (message: string): DomainError => domainError(ReceivablesErrorCodes.INVALID_STATE, message);

/** Oldest credit date first, then id (BR-BIL-05): a total order, so a replay chooses the same lots. */
const oldestFirst = (a: CreditLot, b: CreditLot): number => {
  if (a.creditOn !== b.creditOn) return a.creditOn < b.creditOn ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/**
 * BIL-12 / BR-BIL-05: applies lots oldest first to an amount owed, never beyond it. A lot used only in part keeps its
 * remainder. A negative remainder or a negative amount owed is refused, never clamped.
 */
export function allocateCredit(lots: readonly CreditLot[], owedMinor: bigint): Result<CreditUse[], DomainError> {
  if (owedMinor < 0n) return err(invalid('An amount owed cannot be negative (BR-MNY-04)'));
  if (lots.some((l) => l.remainingMinor < 0n))
    return err(invalid('A credit lot cannot hold a negative remainder (ADR-0015)'));
  const uses: CreditUse[] = [];
  let left = owedMinor;
  for (const lot of [...lots].sort(oldestFirst)) {
    if (left === 0n) break;
    if (lot.remainingMinor === 0n) continue;
    const amount = lot.remainingMinor < left ? lot.remainingMinor : left;
    uses.push({ lotId: lot.id, amountMinor: amount });
    left -= amount;
  }
  return ok(uses);
}

/**
 * ADR-0011 / ADR-0015: the settlement state of a posted invoice from the amount allocated to it (payments and applied
 * credit alike). Zero is posted, the whole total is paid, anything between is partially paid.
 */
export function settlementOf(totalMinor: bigint, allocatedMinor: bigint): Result<InvoiceState, DomainError> {
  if (allocatedMinor < 0n || allocatedMinor > totalMinor)
    return err(invalid('The amount allocated to an invoice must be between zero and its total (BR-MNY-04)'));
  if (allocatedMinor === 0n) return ok('posted');
  return ok(allocatedMinor === totalMinor ? 'paid' : 'partially_paid');
}

/**
 * OQ-62: the amount a reversal returns to its lot. Only a live application (a positive amount, not yet reversed) can be
 * reversed, once; the reversal carries the negative of that amount.
 */
export function reversalAmountOf(application: {
  readonly amountMinor: bigint;
  readonly reversed: boolean;
}): Result<bigint, DomainError> {
  if (application.reversed) return err(invalid('A credit application is reversed at most once (OQ-62)'));
  if (application.amountMinor <= 0n) return err(invalid('Only an applied credit can be reversed (OQ-62)'));
  return ok(-application.amountMinor);
}
