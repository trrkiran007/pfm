import {
  compareLocalDate,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import type { ManualInvoiceRequest } from './allocation';
import { settlementOf } from './credit';
import { invoiceMachine, type InvoiceState } from './invoice-machine';
import type { LedgerDelta } from './ledger';
import {
  CHEQUE_PAYMENT_STATES,
  chequePaymentMachine,
  decisionTransition,
  type ChequePaymentState,
  type DecidablePayment,
  type PaymentState,
} from './payment-machine';
import type { ReceiptState } from './receipt-machine';

/**
 * I5 slice 3 (PAY-05, BR-PAY-05, RCT-06, E2E-04, OQ-05, OQ-06, OQ-07, OQ-103, OQ-112; ADR-0011 ruling 3 and Addendum A): the
 * cheque path decided purely. The posting transaction reads the rows under its locks (ADR-0015 with addendum E), calls these
 * and writes what they return. Money is bigint paise (BR-MNY-01).
 */

const invalidState = (message: string, details: Readonly<Record<string, unknown>>[] = []): DomainError =>
  domainError('INVALID_STATE', message, details);
const invalidField = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

const isChequeState = (state: string): state is ChequePaymentState =>
  (CHEQUE_PAYMENT_STATES as readonly string[]).includes(state);

/**
 * ADR-0011 / OQ-112 (slice 2 fix gap, architect m9): the state a staff decision (confirm or reject) moves a payment to. A cheque
 * goes through the cheque machine (`pending_confirmation` -> `received` | `rejected`); every other payment keeps the slice 2
 * dispatch (`decisionTransition`), unchanged. Anything else is INVALID_STATE.
 */
export function paymentDecisionTransition(
  payment: DecidablePayment,
  decision: 'confirm' | 'reject',
): Result<PaymentState, DomainError> {
  if (payment.channel !== 'offline' || payment.mode !== 'cheque') return decisionTransition(payment, decision);
  if (!isChequeState(payment.state)) return err(invalidState(`A cheque cannot be in ${payment.state}`));
  return chequePaymentMachine.transition(payment.state, decision === 'confirm' ? 'received' : 'rejected');
}

/** PAY-05: the states the cheque status route moves a cheque to. */
export const CHEQUE_STATUS_TARGETS = ['deposited', 'cleared', 'bounced'] as const;
export type ChequeStatusTarget = (typeof CHEQUE_STATUS_TARGETS)[number];

/**
 * PAY-05 / ADR-0011: the cheque status route moves a cheque only along `received` -> `deposited` -> `cleared` | `bounced`. A
 * target outside the three is VALIDATION_FAILED; a payment that is not a cheque, or a step the machine does not allow, is
 * INVALID_STATE (409).
 */
export function chequeStatusTransition(
  payment: DecidablePayment,
  target: ChequeStatusTarget,
): Result<ChequeStatusTarget, DomainError> {
  if (!(CHEQUE_STATUS_TARGETS as readonly string[]).includes(target))
    return err(invalidField('status', 'must be deposited, cleared or bounced'));
  if (payment.channel !== 'offline' || payment.mode !== 'cheque')
    return err(invalidState('Only a cheque has a cheque status'));
  if (!isChequeState(payment.state)) return err(invalidState(`A cheque cannot be in ${payment.state}`));
  const moved = chequePaymentMachine.transition(payment.state, target);
  if (!moved.ok) return moved;
  return ok(target);
}

/** What one cheque step does to the allocations, the money and the receipt (OQ-05). */
export interface ChequeStepEffects {
  readonly allocations:
    | 'none'
    | 'record_provisional'
    | 'record_effective'
    | 'clear_provisional'
    | 'reverse_provisional'
    | 'reverse_effective';
  /** `takes_effect`: invoice states, paid amounts, one ledger row and the overpayment lot; `reversed`: their exact reversal. */
  readonly money: 'none' | 'takes_effect' | 'reversed';
  /** The state the receipt moves to (created `provisional` at received), or null when it does not change. */
  readonly receipt: ReceiptState | null;
  /** Architect m6: `payment.succeeded.v1` is emitted exactly when the money takes effect. */
  readonly paymentSucceeded: boolean;
}

/**
 * BR-PAY-05 / OQ-05 / ADR-0011 ruling 3: the effects of a cheque step by the "credit on receipt" setting in force when the
 * cheque was received. Off: allocations are provisional at `received` and take effect at `cleared`; on: they take effect at
 * `received` and `cleared` changes nothing financial. `deposited` has no effect. A bounce reverses what took effect.
 */
export function chequeStepEffects(
  step: 'received' | 'deposited' | 'cleared' | 'bounced',
  creditOnReceipt: boolean,
): ChequeStepEffects {
  switch (step) {
    case 'received':
      return creditOnReceipt
        ? { allocations: 'record_effective', money: 'takes_effect', receipt: 'provisional', paymentSucceeded: true }
        : { allocations: 'record_provisional', money: 'none', receipt: 'provisional', paymentSucceeded: false };
    case 'deposited':
      return { allocations: 'none', money: 'none', receipt: null, paymentSucceeded: false };
    case 'cleared':
      return creditOnReceipt
        ? { allocations: 'none', money: 'none', receipt: 'issued', paymentSucceeded: false }
        : { allocations: 'clear_provisional', money: 'takes_effect', receipt: 'issued', paymentSucceeded: true };
    case 'bounced':
      return creditOnReceipt
        ? { allocations: 'reverse_effective', money: 'reversed', receipt: 'cancelled', paymentSucceeded: false }
        : { allocations: 'reverse_provisional', money: 'none', receipt: 'cancelled', paymentSucceeded: false };
  }
}

/**
 * BR-MNY-04 / R-01 / OQ-05: whether a payment's money is in effect now (its allocations, ledger row and advance lot stand). A
 * non-cheque payment: once posted. A cheque: at received or deposited only with credit on receipt, once cleared always, never
 * once bounced or before it is received.
 */
export function paymentMoneyInEffect(p: {
  readonly mode: string;
  readonly state: PaymentState;
  readonly posted: boolean;
  readonly creditOnReceipt: boolean | null;
}): boolean {
  if (p.mode !== 'cheque') return p.posted;
  if (p.state === 'received' || p.state === 'deposited') return p.creditOnReceipt === true;
  return p.state === 'cleared' || p.state === 'reversed';
}

/** One allocation row of a payment as stored (append-only): positive, or a reversal (negative, naming what it reverses). */
export interface PaymentAllocationFact {
  readonly id: string;
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly provisional: boolean;
  readonly reversesId: string | null;
}

/** One new reversal row: the negative of the allocation it reverses, of the same kind. */
export interface AllocationReversal {
  readonly reversesId: string;
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly provisional: boolean;
}

/** An invoice a reversal reopens, read under its row lock. */
export interface ReopenedInvoice {
  readonly invoiceId: string;
  readonly totalMinor: bigint;
  readonly paidMinor: bigint;
  readonly state: InvoiceState;
}

/** An overpayment lot of the payment that is not reversed yet, read under the account lock. */
export interface PaymentLotFact {
  readonly lotId: string;
  readonly originalMinor: bigint;
  readonly remainingMinor: bigint;
}

export interface InvoiceReopening {
  readonly invoiceId: string;
  readonly amountMinor: bigint;
  readonly paidAfterMinor: bigint;
  readonly stateAfter: InvoiceState;
}

export interface BounceReversal {
  readonly reversals: readonly AllocationReversal[];
  readonly invoices: readonly InvoiceReopening[];
  readonly lotReversals: readonly { readonly lotId: string; readonly amountMinor: bigint }[];
  /** What the reversed allocations held, paise. */
  readonly reversedMinor: bigint;
  /** What the reversed lots held, paise. */
  readonly advanceMinor: bigint;
  /** One ledger row restoring the dues and removing the advance; null when the money had not taken effect. */
  readonly ledger: LedgerDelta | null;
}

/** The live allocations: original rows (not reversals) that no reversal row names. */
function liveAllocations(rows: readonly PaymentAllocationFact[]): PaymentAllocationFact[] {
  const reversed = new Set(rows.filter((r) => r.reversesId !== null).map((r) => r.reversesId as string));
  return rows.filter((r) => r.reversesId === null && !reversed.has(r.id));
}

const reversalOf = (a: PaymentAllocationFact): AllocationReversal => ({
  reversesId: a.id,
  invoiceId: a.invoiceId,
  amountMinor: -a.amountMinor,
  provisional: a.provisional,
});

/**
 * PAY-05 / E2E-04 / RCT-06 / BR-MNY-03 / BR-MNY-04: a bounce reverses exactly what the cheque did, append-only. With the money
 * in effect (credit on receipt): every live effective allocation gets a reversal row, its invoice goes back through the invoice
 * machine (`paid` / `partially_paid` -> `partially_paid` / `posted`), every overpayment lot of the cheque is reversed whole,
 * and one ledger delta restores the dues and removes the advance; reversals plus lots must equal the payment. Without it, only
 * the live provisional allocations are reversed and nothing financial changes. A lot that a later invoice already used in part
 * refuses the bounce (INVALID_STATE `advance_applied`): the rule for that case is proposed to the owner, not invented here.
 */
export function bounceReversal(input: {
  readonly amountMinor: bigint;
  readonly moneyInEffect: boolean;
  readonly allocations: readonly PaymentAllocationFact[];
  readonly invoices: readonly ReopenedInvoice[];
  readonly lots: readonly PaymentLotFact[];
}): Result<BounceReversal, DomainError> {
  const live = liveAllocations(input.allocations);
  if (live.some((a) => a.provisional === input.moneyInEffect))
    return err(
      invalidState(
        input.moneyInEffect
          ? 'A provisional allocation is still live although the money took effect (OQ-05)'
          : 'An effective allocation is live although the money has not taken effect (OQ-05)',
      ),
    );
  const reversals = live.map(reversalOf);
  const reversedMinor = live.reduce((sum, a) => sum + a.amountMinor, 0n);
  if (!input.moneyInEffect)
    return ok({ reversals, invoices: [], lotReversals: [], reversedMinor, advanceMinor: 0n, ledger: null });

  const byId = new Map(input.invoices.map((i) => [i.invoiceId, i] as const));
  const paid = new Map<string, bigint>();
  const reopened: InvoiceReopening[] = [];
  for (const a of live) {
    const invoice = byId.get(a.invoiceId);
    if (!invoice) return err(invalidState('An invoice the cheque settled was not read for its reversal'));
    if (invoice.state !== 'paid' && invoice.state !== 'partially_paid')
      return err(invalidState('Only a paid or partially paid invoice can be reopened by a bounce (ADR-0011)'));
    const before = paid.get(a.invoiceId) ?? invoice.paidMinor;
    const after = before - a.amountMinor;
    if (after < 0n) return err(invalidState('A reversal would make an invoice’s paid amount negative (BR-MNY-04)'));
    paid.set(a.invoiceId, after);
    reopened.push({
      invoiceId: a.invoiceId,
      amountMinor: a.amountMinor,
      paidAfterMinor: after,
      stateAfter: invoice.state,
    });
  }
  const invoices: InvoiceReopening[] = [];
  for (const r of reopened) {
    const invoice = byId.get(r.invoiceId) as ReopenedInvoice;
    const settled = settlementOf(invoice.totalMinor, r.paidAfterMinor);
    if (!settled.ok) return settled;
    const moved =
      settled.value === invoice.state ? ok(invoice.state) : invoiceMachine.transition(invoice.state, settled.value);
    if (!moved.ok) return moved;
    invoices.push({ ...r, stateAfter: moved.value });
  }

  if (input.lots.some((l) => l.remainingMinor !== l.originalMinor))
    return err(
      invalidState('The advance from this cheque was already used by an invoice; reverse that application first', [
        { reason: 'advance_applied' },
      ]),
    );
  const lotReversals = input.lots.map((l) => ({ lotId: l.lotId, amountMinor: l.originalMinor }));
  const advanceMinor = lotReversals.reduce((sum, l) => sum + l.amountMinor, 0n);
  if (reversedMinor + advanceMinor !== input.amountMinor)
    return err(invalidState('The reversed allocations and advance must add up to the cheque (BR-MNY-04)'));
  return ok({
    reversals,
    invoices,
    lotReversals,
    reversedMinor,
    advanceMinor,
    ledger: { balanceDelta: reversedMinor, advanceDelta: -advanceMinor },
  });
}

/**
 * OQ-05: at clearance (credit on receipt off) the cheque's live provisional allocations are reversed (append-only, provisional
 * rows) and requested again as effective invoice-level amounts, which the posting re-validates against the invoices under
 * their locks. A live effective allocation means the money already took effect (INVALID_STATE).
 */
export function provisionalClearing(
  allocations: readonly PaymentAllocationFact[],
): Result<{ readonly reversals: AllocationReversal[]; readonly requested: ManualInvoiceRequest[] }, DomainError> {
  const live = liveAllocations(allocations);
  if (live.some((a) => !a.provisional))
    return err(invalidState('The cheque’s allocations already took effect (OQ-05)'));
  return ok({
    reversals: live.map(reversalOf),
    requested: live.map((a) => ({ invoiceId: a.invoiceId, amountMinor: a.amountMinor })),
  });
}

/**
 * PAY-05: the date a cheque was deposited, cleared or bounced: a property-local day no later than today and no earlier than the
 * cheque's previous date (the payment date, or the last status date). VALIDATION_FAILED on `date` otherwise.
 */
export function checkChequeStatusDate(input: {
  readonly date: LocalDate;
  readonly today: LocalDate;
  readonly notBefore: LocalDate;
}): Result<LocalDate, DomainError> {
  if (compareLocalDate(input.date, input.today) > 0) return err(invalidField('date', 'cannot be in the future'));
  if (compareLocalDate(input.date, input.notBefore) < 0)
    return err(invalidField('date', 'cannot be before the payment date or the cheque’s previous status date'));
  return ok(input.date);
}

export type BounceChargePlan =
  | { readonly kind: 'none' }
  | { readonly kind: 'skipped'; readonly reason: 'charge_head_inactive' }
  | { readonly kind: 'charge'; readonly chargeHeadId: string; readonly amountMinor: bigint };

/**
 * OQ-103 / PAY-05 (slice 1 note m10): the bounce charge of a property: none when unset; the configured head must still be live
 * at bounce time (otherwise it is skipped, never charged under an archived head); else one charge of the fixed amount.
 */
export function bounceChargePlan(
  settings: { readonly bounceChargeHeadId: string | null; readonly bounceChargeMinor: bigint | null },
  liveHeadIds: ReadonlySet<string>,
): BounceChargePlan {
  if (settings.bounceChargeHeadId === null || settings.bounceChargeMinor === null) return { kind: 'none' };
  if (!liveHeadIds.has(settings.bounceChargeHeadId)) return { kind: 'skipped', reason: 'charge_head_inactive' };
  return { kind: 'charge', chargeHeadId: settings.bounceChargeHeadId, amountMinor: settings.bounceChargeMinor };
}

/** BR-PAY-05 / RCT-06 / OQ-06: the watermark a receipt carries: "Subject to Realisation" while provisional, "Cancelled". */
export type ReceiptWatermark = 'subject_to_realisation' | 'cancelled';

export function receiptWatermark(state: ReceiptState): ReceiptWatermark | null {
  if (state === 'provisional') return 'subject_to_realisation';
  if (state === 'cancelled') return 'cancelled';
  return null;
}

/** PAY-04: a cheque number is 1 to 20 letters, digits or hyphens. */
export const CHEQUE_NUMBER_RE = /^[A-Za-z0-9-]{1,20}$/;

export function isChequeNumber(value: unknown): value is string {
  return typeof value === 'string' && CHEQUE_NUMBER_RE.test(value);
}
