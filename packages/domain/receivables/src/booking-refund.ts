import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/** I6 slice 5 (OQ-210, migration 0102): the ledger entry type of a booking refund credited as a lot (the ADR-0015 list grows). */
export const BOOKING_LEDGER_ENTRY_TYPES = ['booking_refund'] as const;
export type BookingLedgerEntryType = (typeof BOOKING_LEDGER_ENTRY_TYPES)[number];

/** I6 slice 5 (OQ-210): what a booking refund is credited against: its booking invoice's total and what it has received. */
export interface BookingRefundCreditInput {
  /** The refund due (Bookings' refund-due.v1 total, BR-BKG-05). */
  readonly refundMinor: bigint;
  readonly invoiceTotalMinor: bigint;
  /** What the invoice has received (allocations and credit applications, net of reversals). */
  readonly invoicePaidMinor: bigint;
}

export interface BookingRefundCredit {
  /** The `booking_refund` lot: the refund, at most the invoice total. */
  readonly creditedMinor: bigint;
  /** The part applied at once to the invoice's open balance (BR-BIL-05 order: the booking invoice first). */
  readonly appliedMinor: bigint;
  /** The part left as free credit: at most what the invoice received (the cap). */
  readonly freeMinor: bigint;
}

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

/**
 * OQ-210 / BR-BIL-08 / OQ-217: a refund on a booking never cancels its invoice; it is a `booking_refund` credit lot of the refund,
 * at most the invoice total, applied first to the invoice's open balance (an unpaid add-to-invoice booking, a partly paid invoice,
 * or one a reversed payment reopened), so only money the invoice actually received becomes free credit. Pure; bigint paise.
 */
export function bookingRefundCredit(input: BookingRefundCreditInput): Result<BookingRefundCredit, DomainError> {
  const { refundMinor, invoiceTotalMinor, invoicePaidMinor } = input;
  if (refundMinor < 0n) return err(invalid('refundMinor', 'must not be negative'));
  if (invoiceTotalMinor < 0n) return err(invalid('invoiceTotalMinor', 'must not be negative'));
  if (invoicePaidMinor < 0n || invoicePaidMinor > invoiceTotalMinor)
    return err(invalid('invoicePaidMinor', 'must be between 0 and the invoice total'));
  const creditedMinor = refundMinor < invoiceTotalMinor ? refundMinor : invoiceTotalMinor;
  const open = invoiceTotalMinor - invoicePaidMinor;
  const appliedMinor = creditedMinor < open ? creditedMinor : open;
  return ok({ creditedMinor, appliedMinor, freeMinor: creditedMinor - appliedMinor });
}
