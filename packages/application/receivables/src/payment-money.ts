import { abort, must } from '@propsquare/application-kernel';
import {
  nextLedgerEntry,
  paymentEffects,
  paymentRealisation,
  type AllocationInvoice,
  type AllocationResult,
  type PaymentAllocationFact,
  type PaymentEffects,
  type PaymentLedgerEntryType,
} from '@propsquare/domain-receivables';
import { domainError, type LocalDate } from '@propsquare/shared-kernel';
import { versionConflict } from './access';
import { BOOKING_CREDIT_RESERVED, type BookingCreditReservedPayload, type PaymentSucceededPayload } from './events';
import type { PostingContext } from './posting';
import type {
  AccountRow,
  InvoiceLineRow,
  InvoiceRow,
  OpenInvoice,
  PaymentAllocationRow,
  PaymentRow,
  ReceivablesTx,
} from './ports';

/**
 * I5 slices 2 and 3 (BR-PAY-04, BR-MNY-03 to 05, OQ-05, OQ-71, OQ-114; ADR-0015 with addendum E): the money steps a payment
 * posting shares, whether the money takes effect at record (offline), at a cheque's receipt (credit on receipt on) or at its
 * clearance (off). The caller holds the gate, the account and the payment row; the open invoices are locked by `openInvoicesOf`.
 */

/**
 * OQ-114 / BR-PAY-04: an open invoice as the allocation reads it. Each line carries its gross amount (amount plus tax); a charge
 * line carries its charge-head priority (none for ad-hoc and opening lines without one), the round-off line none. The number
 * order (year, then sequence) breaks ties after the due date and is never an identifier. I5 slice 3 (OQ-05): a new allocation
 * also counts the live provisional allocations of cheques not cleared yet (`provisionalMinor`), so a later payment never takes
 * what a cheque holds provisionally; a clearance replays the paid amount only.
 */
export function allocationInvoiceOf(
  invoice: InvoiceRow,
  lines: readonly InvoiceLineRow[],
  provisionalMinor = 0n,
): AllocationInvoice {
  return {
    invoiceId: invoice.id,
    numberOrder: (invoice.financialYear ?? 0) * 1_000_000 + (invoice.sequenceNo ?? 0),
    dueDate: invoice.dueDate,
    totalMinor: invoice.totalMinor,
    settledMinor: invoice.amountPaidMinor + provisionalMinor,
    lines: lines.map((l) => ({
      lineId: l.id,
      kind: l.kind,
      position: l.position,
      priority: l.kind === 'round_off' ? null : (l.allocationPriority ?? null),
      amountMinor: l.amountMinor + l.taxMinor,
    })),
  };
}

/** The allocation rows of a payment as the pure cheque rules read them. */
export const allocationFacts = (rows: readonly PaymentAllocationRow[]): PaymentAllocationFact[] =>
  rows.map((r) => ({
    id: r.id,
    invoiceId: r.invoiceId,
    amountMinor: r.amountMinor,
    provisional: r.provisional,
    reversesId: r.reversesId,
  }));

/** The live allocation rows: originals (not reversals) that no reversal names. */
export function liveAllocationRows(rows: readonly PaymentAllocationRow[]): PaymentAllocationRow[] {
  const reversed = new Set(rows.filter((r) => r.reversesId !== null).map((r) => r.reversesId as string));
  return rows.filter((r) => r.reversesId === null && !reversed.has(r.id));
}

export interface WrittenMoney {
  readonly effects: PaymentEffects;
  readonly allocations: readonly PaymentAllocationRow[];
}

/**
 * BR-MNY-03 / BR-MNY-04 / OQ-71: the money of a payment takes effect: each allocated invoice moves through the invoice machine
 * and takes its paid amount, the allocation rows are written (effective), one ledger row of `entryType` moves dues and advance,
 * the caches follow, and a remainder becomes a `payment_overpayment` lot dated `today`. In this order, in the caller's
 * transaction.
 */
export async function writeEffectiveMoney(
  tx: ReceivablesTx,
  ctx: PostingContext,
  today: LocalDate,
  payment: PaymentRow,
  account: AccountRow,
  allocation: AllocationResult,
  open: readonly OpenInvoice[],
  entryType: PaymentLedgerEntryType,
): Promise<WrittenMoney> {
  const now = ctx.clock.now();
  const effects = must(
    paymentEffects({
      amountMinor: payment.amountMinor,
      allocation,
      invoices: open.map((o) => ({
        invoiceId: o.invoice.id,
        totalMinor: o.invoice.totalMinor,
        paidMinor: o.invoice.amountPaidMinor,
        state: o.invoice.status,
      })),
    }),
  );
  const byId = new Map(open.map((o) => [o.invoice.id, o.invoice] as const));
  for (const e of effects.invoices) {
    const invoice = byId.get(e.invoiceId);
    if (!invoice) abort(domainError('INVALID_STATE', 'An allocated invoice is missing'));
    const saved = await tx.invoices.update(
      { ...invoice, status: e.stateAfter, amountPaidMinor: e.paidAfterMinor, version: invoice.version + 1 },
      invoice.version,
    );
    if (!saved) abort(versionConflict());
  }
  const allocations: PaymentAllocationRow[] = allocation.invoices.map((a) => ({
    id: ctx.ids.next(),
    paymentId: payment.id,
    accountId: account.id,
    invoiceId: a.invoiceId,
    amountMinor: a.amountMinor,
    lines: a.lines,
    provisional: false,
    reversesId: null,
    createdAt: now,
  }));
  if (allocations.length > 0) await tx.payments.insertAllocations(allocations);
  // OQ-71 / BR-MNY-04: one ledger row with both deltas; the caches follow it in the same transaction.
  const next = must(
    nextLedgerEntry(
      { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor },
      effects.ledger,
    ),
  );
  await tx.ledger.append({
    accountId: account.id,
    seq: next.seq,
    businessDate: today,
    entryType,
    refType: 'payment',
    balanceDelta: effects.ledger.balanceDelta,
    advanceDelta: effects.ledger.advanceDelta,
    balanceAfter: next.balanceAfter,
    advanceAfter: next.advanceAfter,
    refId: payment.id,
  });
  await tx.accounts.advance(account.id, {
    balance: next.balanceAfter,
    advance: next.advanceAfter,
    ledgerSeq: next.seq,
  });
  if (effects.advanceMinor > 0n) {
    const lotId = ctx.ids.next();
    await tx.credit.insertLot({
      id: lotId,
      accountId: account.id,
      creditOn: today,
      originalMinor: effects.advanceMinor,
      origin: 'payment_overpayment',
      refType: 'payment',
      refId: payment.id,
    });
    // I6 slice 4 (OQ-212, ADR-0006 step 3): a booking payment's lot is reserved for its booking until Bookings decides; it is
    // never ordinary credit before that (runs, postings and usable credit skip it).
    if (payment.purpose === 'booking' && payment.bookingReference)
      await reserveLots(tx, ctx, today, account.id, payment.bookingReference, [
        { lotId, amountMinor: effects.advanceMinor, paymentId: payment.id },
      ]);
  }
  return { effects, allocations };
}

/**
 * I6 slice 4 (OQ-212, OQ-213): reserves (parts of) lots for a booking under the caller's account lock, in one decision, and
 * announces it (`receivables.booking-credit.reserved.v1`). Answers the reservation decision's id (its first row).
 */
export async function reserveLots(
  tx: ReceivablesTx,
  ctx: PostingContext,
  today: LocalDate,
  accountId: string,
  bookingId: string,
  lots: readonly { readonly lotId: string; readonly amountMinor: bigint; readonly paymentId: string | null }[],
): Promise<string> {
  if (!tx.credit.insertReservations) throw new Error('the credit repository does not reserve lots');
  const rows = lots.map((l) => ({
    id: ctx.ids.next(),
    accountId,
    lotId: l.lotId,
    bookingId,
    paymentId: l.paymentId,
    amountMinor: l.amountMinor,
  }));
  await tx.credit.insertReservations(rows);
  const reservationId = rows[0]?.id ?? ctx.ids.next();
  const payload: BookingCreditReservedPayload = {
    reservationId,
    bookingId,
    accountId,
    lots: rows.map((r) => ({
      creditId: r.lotId,
      source: r.paymentId ? 'booking_payment' : 'account_credit',
      paymentId: r.paymentId,
      amountMinor: r.amountMinor.toString(),
    })),
    totalReservedMinor: rows.reduce((sum, r) => sum + r.amountMinor, 0n).toString(),
    reservedOn: today,
  };
  await tx.outbox.append({
    type: BOOKING_CREDIT_RESERVED,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    aggregateId: reservationId,
    payload,
  });
  return reservationId;
}

/** Architect m6 / ADR-0006 / OQ-128: the `payment.succeeded.v1` payload of money that just took effect on `postedOn`. */
export function succeededPayload(
  payment: PaymentRow,
  account: AccountRow,
  collectingEntityId: string,
  effects: PaymentEffects,
  receiptId: string,
  postedOn: LocalDate,
): PaymentSucceededPayload {
  return {
    paymentId: payment.id,
    accountId: account.id,
    collectingEntityId,
    channel: payment.channel,
    mode: payment.mode,
    paymentDate: payment.paymentDate,
    amountMinor: payment.amountMinor.toString(),
    allocatedMinor: effects.allocatedMinor.toString(),
    advanceMinor: effects.advanceMinor.toString(),
    allocations: effects.invoices.map((e) => ({
      invoiceId: e.invoiceId,
      amountMinor: e.amountMinor.toString(),
      state: e.stateAfter as 'partially_paid' | 'paid',
    })),
    receiptId,
    // OQ-128: a cheque whose money took effect at received (credit on receipt) is subject to realisation.
    realisation: paymentRealisation({ mode: payment.mode, state: payment.state }),
    // ADR-0015 addendum F: the posting day (the ledger business date); paymentDate stays a display field.
    postedOn,
    // I5 slice 4 fix (OQ-147): an online payment names what it is for (additive, optional).
    ...(payment.purpose ? { purpose: payment.purpose } : {}),
    ...(payment.bookingReference ? { bookingId: payment.bookingReference } : {}),
    // I6 slice 4 (OQ-142, OQ-216): a capture flagged for review never confirms a booking.
    ...(payment.captureReview ? { captureReview: payment.captureReview } : {}),
  };
}
