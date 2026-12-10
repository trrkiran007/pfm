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
  /**
   * I6 slice 8 fix F5 (arch M2): the booking lots already on this invoice (its `deposit_release` lot), so all booking lots
   * together never exceed what the invoice received. Default 0.
   */
  readonly otherBookingLotsMinor?: bigint;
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
  const other = input.otherBookingLotsMinor ?? 0n;
  if (refundMinor < 0n) return err(invalid('refundMinor', 'must not be negative'));
  if (other < 0n) return err(invalid('otherBookingLotsMinor', 'must not be negative'));
  if (invoiceTotalMinor < 0n) return err(invalid('invoiceTotalMinor', 'must not be negative'));
  if (invoicePaidMinor < 0n || invoicePaidMinor > invoiceTotalMinor)
    return err(invalid('invoicePaidMinor', 'must be between 0 and the invoice total'));
  // F5 (arch M2, R13 per invoice): at most the room the other booking lots leave on the invoice.
  const room = invoiceTotalMinor > other ? invoiceTotalMinor - other : 0n;
  const creditedMinor = refundMinor < room ? refundMinor : room;
  const open = invoiceTotalMinor - invoicePaidMinor;
  const appliedMinor = creditedMinor < open ? creditedMinor : open;
  return ok({ creditedMinor, appliedMinor, freeMinor: creditedMinor - appliedMinor });
}

/** I6 slice 5 fix F1 (OQ-217, OQ-210): what the booking invoice's refund lot can settle again once a reversal reopened it. */
export interface RefundLotReapplicationInput {
  /** What the `booking_refund` lot still holds (original less net applications, live reservations excluded). */
  readonly lotRemainingMinor: bigint;
  readonly invoiceTotalMinor: bigint;
  /** What the invoice has received after the reversal. */
  readonly invoicePaidMinor: bigint;
}

export interface RefundLotReapplication {
  /** Applied from the lot to the reopened invoice (BR-BIL-05: the booking invoice first). */
  readonly appliedMinor: bigint;
  /** What the lot can no longer cover (spent meanwhile): the invoice keeps owing it, and it is alerted. */
  readonly debtMinor: bigint;
}

/**
 * F1 (OQ-217 / OQ-210): a payment reversed after its booking was refunded reopens the booking invoice; the refund lot was credit
 * the reversed money paid for, so its unspent remainder settles that invoice first: applied = min(remainder, open balance), and
 * any open balance left is a debt (the lot was spent on other invoices meanwhile). Pure; bigint paise.
 */
export function refundLotReapplication(
  input: RefundLotReapplicationInput,
): Result<RefundLotReapplication, DomainError> {
  const { lotRemainingMinor, invoiceTotalMinor, invoicePaidMinor } = input;
  if (lotRemainingMinor < 0n) return err(invalid('lotRemainingMinor', 'must not be negative'));
  if (invoiceTotalMinor < 0n) return err(invalid('invoiceTotalMinor', 'must not be negative'));
  if (invoicePaidMinor < 0n || invoicePaidMinor > invoiceTotalMinor)
    return err(invalid('invoicePaidMinor', 'must be between 0 and the invoice total'));
  const open = invoiceTotalMinor - invoicePaidMinor;
  const appliedMinor = lotRemainingMinor < open ? lotRemainingMinor : open;
  return ok({ appliedMinor, debtMinor: open - appliedMinor });
}

/** One live reservation of a booking, oldest first. */
export interface LiveReservationAmount {
  readonly id: string;
  readonly amountMinor: bigint;
}

export interface PartialReservationRelease {
  /** Every live reservation released (append-only release rows); empty when nothing is released. */
  readonly releaseIds: readonly string[];
  /** What becomes ordinary credit: min(refund, reserved). */
  readonly releasedMinor: bigint;
  /** What stays reserved for the booking (OQ-264 staff exit). */
  readonly keptMinor: bigint;
  /** The kept amount reserved again, from the oldest released reservation first (its lot and payment). */
  readonly rereserve: readonly { readonly fromId: string; readonly amountMinor: bigint }[];
}

/**
 * F3 (BR-BKG-05, OQ-264): a confirmed booking whose charge was `not_postable` keeps its money reserved; its cancellation releases
 * only the refund it is due as ordinary credit. Every live reservation is released and the kept amount (reserved less the refund)
 * reserved again from the oldest reservation first; a refund of 0 changes nothing, a refund of the whole reservation releases all.
 */
export function partialReservationRelease(
  live: readonly LiveReservationAmount[],
  refundMinor: bigint,
): Result<PartialReservationRelease, DomainError> {
  if (refundMinor < 0n) return err(invalid('refundMinor', 'must not be negative'));
  if (live.some((r) => r.amountMinor <= 0n)) return err(invalid('amountMinor', 'a reservation must be above 0'));
  const reserved = live.reduce((sum, r) => sum + r.amountMinor, 0n);
  const releasedMinor = refundMinor < reserved ? refundMinor : reserved;
  const keptMinor = reserved - releasedMinor;
  if (releasedMinor === 0n) return ok({ releaseIds: [], releasedMinor, keptMinor, rereserve: [] });
  const rereserve: { fromId: string; amountMinor: bigint }[] = [];
  let left = keptMinor;
  for (const r of live) {
    if (left === 0n) break;
    const take = r.amountMinor < left ? r.amountMinor : left;
    rereserve.push({ fromId: r.id, amountMinor: take });
    left -= take;
  }
  return ok({ releaseIds: live.map((r) => r.id), releasedMinor, keptMinor, rereserve });
}
