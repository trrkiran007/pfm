import { abort, auditBy, must } from '@propsquare/application-kernel';
import { receiptMachine, reversalEntityCheck, reversalTransition } from '@propsquare/domain-receivables';
import { domainError, type Clock } from '@propsquare/shared-kernel';
import { versionConflict } from './access';
import { reversePaymentMoney, type MoneyReversal, type RefundDebt } from './cheque-posting';
import {
  PAYMENT_REVERSED,
  RECEIPT_CANCELLED,
  type PaymentReversedPayload,
  type ReceiptCancelledPayload,
} from './events';
import { enterPostingGate, type PostingContext, type PostingGate } from './posting';
import type { AccountRow, PaymentRow, ReceivablesTx, ReversalRequestRow } from './ports';

/**
 * I5 slice 5 (PAY-07, OQ-07, RCT-06, BR-PAY-08, BR-MNY-03 to 05, OQ-126, OQ-128; ADR-0011, ADR-0015 with addenda E and F): the
 * posting of an approved reversal, inside the caller's transaction after it took the posting gate FOR SHARE, the payer's account
 * FOR UPDATE and the payment row FOR UPDATE (in that order) and decided the request. The money is reversed exactly as a bounce
 * reverses a cheque (`reversePaymentMoney`, reused): the lot's credit applications newest first, the allocations, the lot, the
 * union of the touched invoices locked once in ascending id and reopened through the invoice machine, one `payment_reversed`
 * ledger row on the posting day. Then the payment moves to `reversed`, its receipt to `cancelled` keeping its number (the receipt
 * row last), and `payment.reversed.v1` and `receipt.cancelled.v1` (cause `payment_reversed`) leave through the outbox. An online
 * reversal moves only our books: no gateway refund is made (PAY-13 is R1).
 *
 * I5 slice 5 fix (OQ-155, architect M1, m3 and m4): the approval enters the full posting gate (`enterReversalGate`), the
 * receipt is read and checked before any money moves, and a cheque's history gains its `cleared` → `reversed` step.
 */

/**
 * OQ-155 / ADR-0015 (decision and addendum C): a reversal approval is a money write like any other, so it runs the one posting-gate
 * check (the gate FOR SHARE, the issuer on the property-local day, NO_COLLECTING_ENTITY and ENTITY_CHANGE_PENDING), then posts only
 * under the entity the payment was recorded with (INVALID_STATE `entity_changed` once another is in force, as a cheque status
 * change). A rejection moves no money and does not enter the gate.
 */
export async function enterReversalGate(
  tx: ReceivablesTx,
  ctx: { readonly timezone: string; readonly clock: Clock },
  payment: Pick<PaymentRow, 'collectingEntityId'>,
): Promise<PostingGate> {
  const gate = await enterPostingGate(tx, ctx);
  must(reversalEntityCheck({ paymentEntityId: payment.collectingEntityId, inForceEntityId: gate.entity.id }));
  return gate;
}

const REVERSAL_CAUSE = {
  entryType: 'payment_reversed',
  creditReason: 'Payment reversed (PAY-07, OQ-126)',
  lotReason: 'Payment reversed (PAY-07)',
} as const;

const line = (i: MoneyReversal['invoices'][number]) => ({
  invoiceId: i.invoiceId,
  amountMinor: i.amountMinor.toString(),
  state: i.state,
});

export async function postReversal(
  tx: ReceivablesTx,
  ctx: PostingContext,
  gate: PostingGate,
  payment: PaymentRow,
  account: AccountRow,
  request: ReversalRequestRow,
  /** I6 slice 5 fix F1 (OQ-217): told of each refunded booking invoice its refund lot could no longer settle in full. */
  onRefundDebt?: (debt: RefundDebt) => void,
): Promise<PaymentRow> {
  const target = must(reversalTransition(payment));
  // Architect m4 / BR-PAY-08: the one receipt is read and checked before any money moves; it is written last (addendum E).
  const receipt = (await tx.receipts.ofPayments([payment.id])).get(payment.id);
  if (!receipt) abort(domainError('INVALID_STATE', 'The payment has no receipt (BR-PAY-08)'));
  const state = must(receiptMachine.transition(receipt.state, 'cancelled'));
  const money = await reversePaymentMoney(tx, ctx, gate, payment, account, REVERSAL_CAUSE);
  for (const debt of money.refundDebts ?? []) onRefundDebt?.(debt);
  const moved: PaymentRow = { ...payment, state: target, version: payment.version + 1 };
  if (!(await tx.payments.update(moved, payment.version))) abort(versionConflict());
  const now = ctx.clock.now();
  // Architect m3 (PAY-05): a cheque's history gains the step cleared -> reversed on the posting day, by the approver; the reason
  // stays on the reversal request.
  if (payment.mode === 'cheque')
    await tx.payments.insertStatusChange({
      id: ctx.ids.next(),
      paymentId: payment.id,
      fromState: payment.state,
      toState: target,
      statusDate: gate.today,
      reason: null,
      bounceChargeOutcome: null,
      bounceChargeInvoiceId: null,
      createdBy: ctx.actor.userId,
      createdAt: now,
    });

  // RCT-06 / OQ-06: the receipt is cancelled and keeps its number (ADR-0015 addendum E: the receipt row last).
  // OQ-173: the cancellation is dated with the posting gate's day, the business date of the reversal's ledger entries.
  if (!(await tx.receipts.setState(receipt.id, { state, cancelledAt: now, cancelledOn: gate.today }, receipt.version)))
    abort(versionConflict());
  const receiptVersion = receipt.version + 1;

  await tx.audit.record({
    action: 'receivables.payment.reversed',
    entityType: 'payment',
    entityId: payment.id,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    ...auditBy(ctx.actor, ctx.meta),
    before: { state: payment.state },
    // ADR-0014: ids, dates and paise only; the reasons are free text and stay on the request row.
    after: {
      state: target,
      requestId: request.id,
      reversedOn: gate.today,
      reversedMinor: money.reversedMinor.toString(),
      advanceReversedMinor: money.advanceMinor.toString(),
      invoices: money.invoices.map((i) => i.invoiceId),
      creditReversedMinor: money.creditReversedMinor.toString(),
      creditInvoices: money.creditInvoices.map((i) => i.invoiceId),
      gatewayRefund: false,
    },
  });
  await tx.audit.record({
    action: 'receivables.receipt.cancelled',
    entityType: 'receipt',
    entityId: receipt.id,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    ...auditBy(ctx.actor, ctx.meta),
    before: { state: receipt.state },
    after: { state, number: receipt.number, cause: 'payment_reversed' },
  });

  const reversed: PaymentReversedPayload = {
    paymentId: payment.id,
    accountId: account.id,
    collectingEntityId: payment.collectingEntityId,
    channel: payment.channel,
    mode: payment.mode,
    requestId: request.id,
    reversedOn: gate.today,
    amountMinor: payment.amountMinor.toString(),
    reversedMinor: money.reversedMinor.toString(),
    advanceReversedMinor: money.advanceMinor.toString(),
    invoices: money.invoices.map(line),
    creditReversedMinor: money.creditReversedMinor.toString(),
    creditInvoices: money.creditInvoices.map(line),
    receiptId: receipt.id,
    receiptVersion,
    paymentVersion: moved.version,
    // OQ-157 (additive, optional, as payment.succeeded.v1 after OQ-147): what the payment was for and the booking it paid.
    ...(payment.purpose ? { purpose: payment.purpose } : {}),
    ...(payment.bookingReference ? { bookingId: payment.bookingReference } : {}),
  };
  await tx.outbox.append({
    type: PAYMENT_REVERSED,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    aggregateId: payment.id,
    payload: reversed,
  });
  const cancelled: ReceiptCancelledPayload = {
    receiptId: receipt.id,
    paymentId: payment.id,
    accountId: account.id,
    state: 'cancelled',
    amountMinor: payment.amountMinor.toString(),
    cancelledOn: gate.today,
    cause: 'payment_reversed',
    receiptVersion,
  };
  await tx.outbox.append({
    type: RECEIPT_CANCELLED,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    aggregateId: receipt.id,
    payload: cancelled,
  });
  return moved;
}
