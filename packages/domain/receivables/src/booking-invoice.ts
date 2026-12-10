import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { CreditUse } from './credit';
import { invoiceTotals } from './invoice-amounts';

/**
 * I6 slice 4 (AMN-04, OQ-11, OQ-208, OQ-229, BR-MNY-02, ADR-0006 step 5): the booking invoice is posted from the charge snapshot
 * the booking stored at hold time, never repriced. Pure: bigint paise, no clock.
 */
export interface BookingInvoiceSnapshot {
  readonly chargeHeadId: string | null;
  readonly taxRateBp: number;
  readonly hsnSac: string | null;
  readonly lineDescription: string | null;
  readonly roundOffEnabled: boolean;
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
  readonly depositMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly totalMinor: bigint;
}

/** One line of a booking invoice, as the posting engine takes it (explicit rate, never the head's current rate). */
export interface BookingInvoiceLine {
  readonly description: string;
  readonly hsnSac: string | null;
  readonly taxRateBp: bigint;
  readonly amountMinor: bigint;
  readonly chargeHeadId: string | null;
}

export interface BookingInvoiceLines {
  readonly lines: readonly BookingInvoiceLine[];
  readonly roundOffEnabled: boolean;
  readonly totalMinor: bigint;
}

/** OQ-11: the untaxed deposit line of a booking invoice (a refundable deposit is not revenue). */
export const DEPOSIT_LINE_DESCRIPTION = 'Refundable security deposit';

const invariant = (field: string, message: string): DomainError =>
  domainError('BOOKING_CHARGE_INVARIANT', 'The booking charge does not match the quote', [{ field, message }]);

/**
 * OQ-208 / OQ-229 / OQ-240: the lines of a booking invoice from its snapshot: the fee at the snapshot's rate under its head with
 * its HSN/SAC and description, the deposit untaxed, round-off as the snapshot's setting. The lines must give the snapshot's tax,
 * round-off and total through invoiceTotals (the one BR-MNY-02 definition); anything else is BOOKING_CHARGE_INVARIANT (the caller
 * alerts and posts nothing).
 */
export function bookingInvoiceLines(s: BookingInvoiceSnapshot): Result<BookingInvoiceLines, DomainError> {
  const lines: BookingInvoiceLine[] = [];
  if (s.feeMinor > 0n) {
    if (s.chargeHeadId === null || s.lineDescription === null)
      return err(invariant('chargeHeadId', 'a fee posts under its charge head with its description'));
    lines.push({
      description: s.lineDescription,
      hsnSac: s.hsnSac,
      taxRateBp: BigInt(s.taxRateBp),
      amountMinor: s.feeMinor,
      chargeHeadId: s.chargeHeadId,
    });
  }
  if (s.depositMinor > 0n)
    lines.push({
      description: DEPOSIT_LINE_DESCRIPTION,
      hsnSac: null,
      taxRateBp: 0n,
      amountMinor: s.depositMinor,
      chargeHeadId: null,
    });
  if (lines.length === 0) return err(invariant('total', 'a booking invoice has at least one line'));
  const totals = invoiceTotals(lines, s.roundOffEnabled);
  if (!totals.ok) return err(invariant('total', 'the lines cannot be posted'));
  if (totals.value.taxMinor !== s.taxMinor) return err(invariant('tax', 'the lines do not give the snapshot tax'));
  if (totals.value.roundOffMinor !== s.roundOffMinor)
    return err(invariant('roundOff', 'the lines do not give the snapshot round-off'));
  if (totals.value.totalMinor !== s.totalMinor)
    return err(invariant('total', 'the lines do not give the snapshot total'));
  return ok({ lines, roundOffEnabled: s.roundOffEnabled, totalMinor: s.totalMinor });
}

/** One lot as the booking settlement reads it: what is usable by anyone, and what is reserved for this booking. */
export interface BookingCreditLot {
  readonly id: string;
  readonly creditOn: string;
  /** Usable by any posting (reservations of every booking already subtracted). */
  readonly remainingMinor: bigint;
  /** Reserved for this booking (OQ-212). */
  readonly reservedMinor: bigint;
}

const byCredit = (a: { creditOn: string; id: string }, b: { creditOn: string; id: string }): number => {
  if (a.creditOn !== b.creditOn) return a.creditOn < b.creditOn ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
};

/**
 * OQ-212 / BR-BIL-05: the booking invoice is settled from the booking's own reserved lots first (in their credit order), then from
 * ordinary credit oldest first, never beyond the amount owed. A lot used in both parts is one use. Negative amounts are refused.
 */
export function allocateBookingCredit(
  lots: readonly BookingCreditLot[],
  owedMinor: bigint,
): Result<CreditUse[], DomainError> {
  if (owedMinor < 0n) return err(domainError('INVALID_STATE', 'An amount owed cannot be negative (BR-MNY-04)'));
  if (lots.some((l) => l.remainingMinor < 0n || l.reservedMinor < 0n))
    return err(domainError('INVALID_STATE', 'A credit lot cannot hold a negative remainder (ADR-0015)'));
  const sorted = [...lots].sort(byCredit);
  const used = new Map<string, bigint>();
  let left = owedMinor;
  const take = (id: string, available: bigint) => {
    if (left === 0n || available <= 0n) return;
    const amount = available < left ? available : left;
    used.set(id, (used.get(id) ?? 0n) + amount);
    left -= amount;
  };
  for (const l of sorted) take(l.id, l.reservedMinor);
  for (const l of sorted) take(l.id, l.remainingMinor);
  const order = [...used.keys()];
  return ok(order.map((lotId) => ({ lotId, amountMinor: used.get(lotId) ?? 0n })));
}

/**
 * OQ-213: pay from credit reserves the account's usable lots oldest first, the last in part, only when together they cover the
 * total (no mixed credit plus gateway payment in MVP); otherwise INSUFFICIENT_CREDIT (422) and nothing is reserved.
 */
export function reserveCreditFor(
  lots: readonly { readonly id: string; readonly creditOn: string; readonly remainingMinor: bigint }[],
  totalMinor: bigint,
): Result<CreditUse[], DomainError> {
  if (totalMinor < 1n) return err(domainError('VALIDATION_FAILED', 'A booking total is at least one paisa'));
  const usable = lots.reduce((sum, l) => sum + (l.remainingMinor > 0n ? l.remainingMinor : 0n), 0n);
  if (usable < totalMinor)
    return err(
      domainError('INSUFFICIENT_CREDIT', 'The account credit does not cover the booking total', [
        { usableMinor: usable.toString(), totalMinor: totalMinor.toString() },
      ]),
    );
  const uses: CreditUse[] = [];
  let left = totalMinor;
  for (const l of [...lots].sort(byCredit)) {
    if (left === 0n) break;
    if (l.remainingMinor <= 0n) continue;
    const amount = l.remainingMinor < left ? l.remainingMinor : left;
    uses.push({ lotId: l.id, amountMinor: amount });
    left -= amount;
  }
  return ok(uses);
}
