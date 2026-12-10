import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/** I6 slice 8 (BKG-12, OQ-220, migration 0109): the ledger entry type of a released deposit credited as a `deposit_release` lot. */
export const DEPOSIT_LEDGER_ENTRY_TYPES = ['deposit_released'] as const;
export type DepositLedgerEntryType = (typeof DEPOSIT_LEDGER_ENTRY_TYPES)[number];

/** I6 slice 8 (OQ-225, R13): what a deposit release is credited against: the booking invoice's deposit line, total and receipts. */
export interface DepositReleaseCreditInput {
  /** The release Bookings decided (`bookings.deposit.released.v1`). */
  readonly releasedMinor: bigint;
  /** The deposit line of the booking invoice (the charge snapshot's deposit, untaxed, OQ-11). */
  readonly depositLineMinor: bigint;
  readonly invoiceTotalMinor: bigint;
  /** What the invoice has received (allocations and credit applications, net of reversals). */
  readonly invoicePaidMinor: bigint;
  /**
   * I6 slice 8 fix F5 (arch M2): the booking lots already on this invoice (its `booking_refund` lot), so all booking lots together
   * never exceed what the invoice received. Default 0.
   */
  readonly otherBookingLotsMinor?: bigint;
}

export interface DepositReleaseCredit {
  /** The `deposit_release` lot: the release, at most the deposit line. */
  readonly creditedMinor: bigint;
  /** The part applied at once to the invoice's open balance (BR-BIL-05 order: the booking invoice first, OQ-210). */
  readonly appliedMinor: bigint;
  /** The part left as free credit: at most the deposit actually received, net of reversals (OQ-225, R13). */
  readonly freeMinor: bigint;
}

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

/**
 * BKG-12 / OQ-220 / OQ-225 (owner ruling R13) / OQ-210: a released deposit is a `deposit_release` credit lot of the release, at
 * most the invoice's deposit line, applied first to the invoice's open balance (an add-to-invoice booking not yet paid, a payment
 * reversed) exactly as a booking refund is. The free part is therefore at most max(0, paid - (total - deposit)): the deposit
 * counted as the last money the invoice received, so a release never creates credit from nothing. The retained part stays on the
 * invoice (no tax change, OQ-220). F5 (arch M2): the cap is per invoice, so the lot is also at most the invoice total less the other
 * booking lots already on it (with the open balance settled first, all booking lots together never exceed what the invoice
 * received). Pure; bigint paise.
 */
export function depositReleaseCredit(input: DepositReleaseCreditInput): Result<DepositReleaseCredit, DomainError> {
  const { releasedMinor, depositLineMinor, invoiceTotalMinor, invoicePaidMinor } = input;
  const other = input.otherBookingLotsMinor ?? 0n;
  if (other < 0n) return err(invalid('otherBookingLotsMinor', 'must not be negative'));
  if (releasedMinor < 0n) return err(invalid('releasedMinor', 'must not be negative'));
  if (invoiceTotalMinor < 0n) return err(invalid('invoiceTotalMinor', 'must not be negative'));
  if (depositLineMinor < 0n || depositLineMinor > invoiceTotalMinor)
    return err(invalid('depositLineMinor', 'must be between 0 and the invoice total'));
  if (invoicePaidMinor < 0n || invoicePaidMinor > invoiceTotalMinor)
    return err(invalid('invoicePaidMinor', 'must be between 0 and the invoice total'));
  const line = releasedMinor < depositLineMinor ? releasedMinor : depositLineMinor;
  // F5 (arch M2, R13 per invoice): the room the other booking lots leave on the invoice.
  const room = invoiceTotalMinor > other ? invoiceTotalMinor - other : 0n;
  const creditedMinor = line < room ? line : room;
  const open = invoiceTotalMinor - invoicePaidMinor;
  const appliedMinor = creditedMinor < open ? creditedMinor : open;
  return ok({ creditedMinor, appliedMinor, freeMinor: creditedMinor - appliedMinor });
}
