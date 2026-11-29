import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { allocate, type AllocationInvoice, type AllocationResult } from './allocation';
import type { InvoiceState } from './invoice-machine';
import {
  ONLINE_PAYMENT_STATES,
  onlinePaymentMachine,
  type OnlinePaymentState,
  type PaymentState,
} from './payment-machine';

/**
 * I5 slice 4 (PAY-01 to PAY-03, BR-PAY-01 to BR-PAY-03, OQ-08, OQ-102, OQ-111, OQ-132; ADR-0011): online payments decided purely.
 * The order amount, the open amount an online or offline allocation may take, the gateway outcome through the online payment
 * machine and the paid-meanwhile split. The webhook signature and Razorpay's checkout signature are infrastructure. Money is
 * bigint paise (BR-MNY-01).
 */

const MAX_MINOR = 9_007_199_254_740_991n;
/** PAY-01: the most invoices one order may name (one billable account, OQ-102). */
export const MAX_ORDER_INVOICES = 50;

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);
const invalidState = (message: string, details: Readonly<Record<string, unknown>>[] = []): DomainError =>
  domainError('INVALID_STATE', message, details);

/**
 * OQ-132 / OQ-05 (recorded in slice 3 for every allocation path): what an invoice still has open to a new payment: its total
 * less what is paid (payments and applied credit) and less what live provisional cheque allocations hold. Never negative.
 */
export function openAmountOf(i: {
  readonly totalMinor: bigint;
  readonly paidMinor: bigint;
  readonly heldMinor: bigint;
}): bigint {
  const open = i.totalMinor - i.paidMinor - i.heldMinor;
  return open > 0n ? open : 0n;
}

/** One invoice an order names, as the order reads it (the held amount from live provisional cheque allocations). */
export interface OrderInvoice {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly state: InvoiceState;
  readonly totalMinor: bigint;
  readonly paidMinor: bigint;
  readonly heldMinor: bigint;
}

/** The order an online payment is created for: one account, the chosen invoices, the amount and their open total. */
export interface OrderAmount {
  readonly accountId: string;
  readonly amountMinor: bigint;
  readonly openTotalMinor: bigint;
  readonly invoiceIds: readonly string[];
}

/**
 * BR-PAY-01 / PAY-02 / OQ-08 / OQ-111 / OQ-102: the amount of an online order for the chosen invoices of one billable account.
 * Partial payment off: exactly the open total (an amount named must equal it). Partial payment on: from the configured minimum
 * (1 paise when none, OQ-111) to the open total; the whole open total is always accepted, even below a larger minimum. No amount
 * named pays the open total. Each invoice is posted or partially paid with something open (a cheque's provisional hold is not
 * open, OQ-132).
 */
export function orderAmount(input: {
  readonly invoices: readonly OrderInvoice[];
  readonly requestedMinor: bigint | null;
  readonly partialPaymentsEnabled: boolean;
  readonly partialMinimumMinor: bigint | null;
}): Result<OrderAmount, DomainError> {
  const { invoices } = input;
  if (invoices.length === 0) return err(invalid('invoiceIds', 'name at least one open invoice'));
  if (invoices.length > MAX_ORDER_INVOICES)
    return err(invalid('invoiceIds', `name at most ${MAX_ORDER_INVOICES} invoices`));
  const seen = new Set<string>();
  for (const i of invoices) {
    if (seen.has(i.invoiceId)) return err(invalid('invoiceIds', 'an invoice is named more than once'));
    seen.add(i.invoiceId);
  }
  const accountId = invoices[0]!.accountId;
  if (invoices.some((i) => i.accountId !== accountId))
    return err(invalid('invoiceIds', 'one online payment pays the invoices of one billable account (OQ-102)'));
  let openTotal = 0n;
  for (const i of invoices) {
    if (i.state !== 'posted' && i.state !== 'partially_paid')
      return err(
        invalidState('Only a posted or partially paid invoice can be paid online (ADR-0011)', [
          { invoiceId: i.invoiceId },
        ]),
      );
    const open = openAmountOf(i);
    if (open === 0n)
      return err(invalidState('This invoice has nothing open to pay (OQ-132)', [{ invoiceId: i.invoiceId }]));
    openTotal += open;
  }
  if (openTotal > MAX_MINOR) return err(invalid('invoiceIds', 'the open total is more than 2^53-1 paise'));
  const requested = input.requestedMinor;
  if (requested !== null && (typeof requested !== 'bigint' || requested < 1n || requested > MAX_MINOR))
    return err(invalid('amountMinor', 'must be a positive whole number of paise up to 2^53-1'));
  const amount = requested ?? openTotal;
  if (!input.partialPaymentsEnabled) {
    if (amount !== openTotal)
      return err(
        invalid('amountMinor', 'partial payment is off: the amount is the open total of the invoices (BR-PAY-01)'),
      );
  } else {
    if (amount > openTotal) return err(invalid('amountMinor', 'is more than the open total of the invoices'));
    const minimum = input.partialMinimumMinor ?? 1n;
    if (amount !== openTotal && amount < minimum)
      return err(
        invalid('amountMinor', `is below the minimum partial payment of ${minimum.toString()} paise (PAY-02)`),
      );
  }
  return ok({
    accountId,
    amountMinor: amount,
    openTotalMinor: openTotal,
    invoiceIds: invoices.map((i) => i.invoiceId),
  });
}

/** PAY-03: the statuses of a gateway payment the application reads (Razorpay's, as the adapter maps them). */
export type GatewayPaymentStatus = 'created' | 'authorized' | 'captured' | 'refunded' | 'failed' | 'unknown' | '';

/** PAY-03 / BR-PAY-01: captured money is success, a failed attempt is failed; anything else changes nothing yet. */
export function gatewayOutcomeOf(status: GatewayPaymentStatus | string): 'success' | 'failed' | null {
  if (status === 'captured') return 'success';
  if (status === 'failed') return 'failed';
  return null;
}

/**
 * ADR-0011: a gateway outcome moves an online payment through its machine (`initiated` -> `success` | `failed`). An offline
 * payment, or an online payment already decided, is INVALID_STATE.
 */
export function onlineOutcomeTransition(
  payment: { readonly channel: 'offline' | 'online'; readonly state: PaymentState },
  outcome: 'success' | 'failed',
): Result<OnlinePaymentState, DomainError> {
  if (payment.channel !== 'online') return err(invalidState('Only an online payment takes a gateway outcome'));
  if (!(ONLINE_PAYMENT_STATES as readonly string[]).includes(payment.state))
    return err(invalidState(`An online payment cannot be in ${payment.state}`));
  return onlinePaymentMachine.transition(payment.state as OnlinePaymentState, outcome);
}

/**
 * BR-PAY-03: at application time an online payment settles the order's invoices as they stand now, oldest due first; what no
 * longer fits (an invoice paid, cancelled or held meanwhile) is the remainder and becomes a `payment_overpayment` advance lot.
 * `invoices` are the order's invoices still open now (the caller leaves out the ones that are not).
 */
export function paidMeanwhileSplit(
  amountMinor: bigint,
  invoices: readonly AllocationInvoice[],
): Result<{ readonly allocation: AllocationResult; readonly paidMeanwhileMinor: bigint }, DomainError> {
  const allocation = allocate(amountMinor, invoices);
  if (!allocation.ok) return allocation;
  return ok({ allocation: allocation.value, paidMeanwhileMinor: allocation.value.advanceMinor });
}

// ---------- I5 slice 4 fix pass (OQ-141, OQ-142, OQ-146; ADR-0011 addendum C) ----------

/** OQ-141: the default validity of an online order (the stored setting `online_order_validity_minutes`), 24 hours. */
export const DEFAULT_ONLINE_ORDER_VALIDITY_MINUTES = 1440;
/** OQ-141: the window a property may store, from 15 minutes to 7 days. */
export const MIN_ONLINE_ORDER_VALIDITY_MINUTES = 15;
export const MAX_ONLINE_ORDER_VALIDITY_MINUTES = 10_080;

/** OQ-141: whether a stored validity window is accepted (whole minutes within the bounds). */
export function validOnlineOrderValidity(minutes: number): boolean {
  return (
    Number.isSafeInteger(minutes) &&
    minutes >= MIN_ONLINE_ORDER_VALIDITY_MINUTES &&
    minutes <= MAX_ONLINE_ORDER_VALIDITY_MINUTES
  );
}

/** OQ-141: an order is past its window from the instant `createdAt + validity` (the clock is passed in). */
export function onlineOrderExpired(createdAt: Date, now: Date, validityMinutes: number): boolean {
  return now.getTime() >= createdAt.getTime() + validityMinutes * 60_000;
}

/**
 * ADR-0011 addendum C (OQ-141): a verified gateway capture (webhook, server verification or the sweep) moves an online payment
 * from `initiated`, or from `failed` (a payer who paid after the order was failed), to `success`. Anything else is INVALID_STATE.
 */
export function gatewayCaptureTransition(payment: {
  readonly channel: 'offline' | 'online';
  readonly state: PaymentState;
}): Result<'success', DomainError> {
  if (payment.channel !== 'online') return err(invalidState('Only an online payment takes a gateway capture'));
  if (payment.state === 'initiated' || payment.state === 'failed') return ok('success');
  return err(invalidState(`An online payment in ${payment.state} takes no capture`));
}

/**
 * OQ-141: what a webhook event means for an order. `payment.failed` is one attempt (the payer may retry on the same order), so it
 * never fails the order; `payment.captured` and `order.paid` carry a capture. Every other event is recorded and not acted on.
 */
export function gatewayEventKind(eventType: string, carriesPayment: boolean): 'capture' | 'attempt_failed' | 'other' {
  if (!carriesPayment) return 'other';
  if (eventType === 'payment.captured' || eventType === 'order.paid') return 'capture';
  if (eventType === 'payment.failed') return 'attempt_failed';
  return 'other';
}

/**
 * OQ-142: what one verified capture of an order does. The capture already recorded on the payment is a duplicate (BR-PAY-02).
 * A different amount or currency, or another capture of an order already paid or reversed, is posted as its own online payment
 * straight to advance credit and flagged for review. Otherwise the order's payment posts.
 */
export function captureDisposition(input: {
  readonly state: PaymentState;
  readonly recordedGatewayPaymentId: string | null;
  readonly orderAmountMinor: bigint;
  readonly captured: { readonly paymentId: string; readonly amountMinor: bigint; readonly currency: string };
}): 'post_order' | 'duplicate' | 'amount_mismatch' | 'second_capture' {
  if (input.recordedGatewayPaymentId !== null && input.recordedGatewayPaymentId === input.captured.paymentId)
    return 'duplicate';
  if (input.captured.currency !== 'INR' || input.captured.amountMinor !== input.orderAmountMinor)
    return 'amount_mismatch';
  if (input.state === 'initiated' || input.state === 'failed') return 'post_order';
  return 'second_capture';
}

/**
 * OQ-141: the sweep of an order past its window, from the gateway's own answer. A captured payment not yet posted is applied
 * (the first in the gateway's list); an authorized one waits (the gateway may still capture it); otherwise the order is unpaid
 * and fails (a later capture still posts, addendum C).
 */
export function sweepDecision(input: {
  readonly orderStatus: string | null;
  readonly payments: readonly { readonly paymentId: string; readonly status: string }[];
  readonly postedGatewayPaymentIds: readonly string[];
}):
  | { readonly kind: 'capture'; readonly paymentId: string }
  | { readonly kind: 'wait'; readonly reason: 'authorized' }
  | { readonly kind: 'fail' } {
  const captured = input.payments.find(
    (p) => p.status === 'captured' && !input.postedGatewayPaymentIds.includes(p.paymentId),
  );
  if (captured) return { kind: 'capture', paymentId: captured.paymentId };
  if (input.payments.some((p) => p.status === 'authorized')) return { kind: 'wait', reason: 'authorized' };
  return { kind: 'fail' };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * OQ-146: one merchant account may serve several properties and Razorpay sends every event to every configured URL. An order is
 * ours only when its notes (which we write at order creation) name a payment id and this property.
 */
export function orderRefIsOurs(
  ref: { readonly paymentId?: string | null; readonly propertyId?: string | null } | null,
  propertyId: string,
): boolean {
  if (!ref) return false;
  return (
    typeof ref.paymentId === 'string' &&
    UUID.test(ref.paymentId) &&
    typeof ref.propertyId === 'string' &&
    ref.propertyId.toLowerCase() === propertyId.toLowerCase()
  );
}
