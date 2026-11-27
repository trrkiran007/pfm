import { domainError, err, ok, type DomainError, type Result, type TenantRole } from '@propsquare/shared-kernel';
import {
  bounceWithCredit,
  type BouncedInvoice,
  type BounceReversal,
  type LotApplicationFact,
  type LotCreditReversal,
  type PaymentAllocationFact,
  type PaymentLotFact,
  type ReopenedInvoice,
} from './cheque';
import type { LedgerDelta } from './ledger';
import { canDecideApproval, type ApprovalDecision } from './payment-approvals';
import {
  CHEQUE_PAYMENT_STATES,
  chequePaymentMachine,
  OFFLINE_PAYMENT_STATES,
  offlinePaymentMachine,
  ONLINE_PAYMENT_STATES,
  onlinePaymentMachine,
  type ChequePaymentState,
  type DecidablePayment,
  type OfflinePaymentState,
  type OnlinePaymentState,
  type PaymentState,
} from './payment-machine';
import type { ReceiptState } from './receipt-machine';

/**
 * I5 slice 5 (PAY-07, OQ-07, RCT-06, BR-PAY-08, BR-MNY-03, BR-MNY-04, OQ-62, OQ-126; ADR-0011 with Addenda A and B, ADR-0015
 * addendum F): a payment reversal decided purely. An accountant (or a tenant administrator) requests it with a reason; a property
 * manager or a tenant administrator, never the requester, approves or rejects it. The approval runs one posting transaction that
 * reverses exactly what the payment did, append-only: the credit its overpayment lot gave later invoices (newest first), its
 * allocations and its lot, with one combined ledger delta. An online reversal moves only our books; a gateway refund is PAY-13
 * (R1).
 */

const invalidState = (message: string, reason: string): DomainError =>
  domainError('INVALID_STATE', message, [{ reason }]);

const within = <S extends string>(states: readonly S[], state: string): state is S =>
  (states as readonly string[]).includes(state);

/**
 * PAY-07 / OQ-07 / ADR-0011: the only legal sources of a reversal are an online or offline `success` and a `cleared` cheque,
 * moved along the payment kind's own machine. Anything else (a cheque before clearance, a bounced or rejected payment, one
 * already reversed, a state outside the kind) is INVALID_STATE `not_reversible`.
 */
export function reversalTransition(payment: DecidablePayment): Result<'reversed', DomainError> {
  const refuse = () =>
    err(invalidState(`A ${payment.mode} payment in ${payment.state} cannot be reversed (ADR-0011)`, 'not_reversible'));
  if (payment.channel === 'online') {
    if (!within<OnlinePaymentState>(ONLINE_PAYMENT_STATES, payment.state)) return refuse();
    const moved = onlinePaymentMachine.transition(payment.state, 'reversed');
    return moved.ok ? ok('reversed') : refuse();
  }
  if (payment.mode === 'cheque') {
    if (!within<ChequePaymentState>(CHEQUE_PAYMENT_STATES, payment.state)) return refuse();
    const moved = chequePaymentMachine.transition(payment.state, 'reversed');
    return moved.ok ? ok('reversed') : refuse();
  }
  if (!within<OfflinePaymentState>(OFFLINE_PAYMENT_STATES, payment.state)) return refuse();
  const moved = offlinePaymentMachine.transition(payment.state, 'reversed');
  return moved.ok ? ok('reversed') : refuse();
}

/**
 * PAY-07: a reversal may be requested when the payment can be reversed and no other request on it waits for a decision (a
 * pending request blocks a second one: INVALID_STATE `reversal_pending`).
 */
export function reversalRequestable(input: {
  readonly payment: DecidablePayment;
  readonly pendingRequest: boolean;
}): Result<true, DomainError> {
  if (input.pendingRequest)
    return err(
      invalidState('A reversal of this payment is already waiting for a decision (PAY-07)', 'reversal_pending'),
    );
  const moved = reversalTransition(input.payment);
  return moved.ok ? ok(true) : moved;
}

/**
 * PAY-05 / PAY-07: while a reversal request waits for a decision, the payment's cheque status does not change (a bounce and a
 * reversal never both reverse one cheque). Only a cleared cheque can carry a request and a cleared cheque has no further
 * status step, so this guard is defence in depth.
 */
export function bounceAllowedWithReversal(pendingRequest: boolean): Result<true, DomainError> {
  if (pendingRequest)
    return err(
      invalidState('A reversal of this cheque is waiting for a decision; decide it first (PAY-07)', 'reversal_pending'),
    );
  return ok(true);
}

/**
 * PAY-07 / OQ-07 / slice 1 note: may this person decide this reversal request? A decided request is decided once
 * (INVALID_STATE `reversal_decided`); the requester never decides it, whatever roles they hold (FORBIDDEN); otherwise any role
 * the decider holds that may give the `reversal` decision (property manager or tenant administrator) suffices.
 */
export function reversalDecision(input: {
  readonly deciderRoles: readonly TenantRole[];
  readonly deciderId: string;
  readonly requestedBy: string;
  readonly decision: ApprovalDecision;
  readonly decided: 'approved' | 'rejected' | null;
}): Result<true, DomainError> {
  if (input.decided !== null)
    return err(invalidState('This reversal request has already been decided (OQ-07)', 'reversal_decided'));
  if (input.deciderId === input.requestedBy)
    return err(
      domainError('FORBIDDEN', 'The person who requested this reversal cannot decide it', [{ kind: 'reversal' }]),
    );
  for (const role of input.deciderRoles) {
    const allowed = canDecideApproval(
      'reversal',
      { role, userId: input.deciderId },
      { recordedBy: input.requestedBy },
      input.decision,
    );
    if (allowed.ok) return allowed;
  }
  return err(domainError('FORBIDDEN', 'Your role cannot decide a payment reversal', [{ kind: 'reversal' }]));
}

/**
 * OQ-155 / ADR-0015 addendum E: an approved reversal posts under the collecting entity the payment was recorded with. The caller
 * entered the full posting gate first (a pending change is ENTITY_CHANGE_PENDING there); when another entity is in force the
 * approval is INVALID_STATE `entity_changed`, as a cheque status change is. A waiting request blocks a change (`reversal_pending`
 * of `blockersOfChange`), so this is met only by a request made while a change was already scheduled.
 */
export function reversalEntityCheck(input: {
  readonly paymentEntityId: string;
  readonly inForceEntityId: string;
}): Result<true, DomainError> {
  if (input.paymentEntityId !== input.inForceEntityId)
    return err(invalidState('The collecting entity changed since this payment was recorded', 'entity_changed'));
  return ok(true);
}

/** The whole reversal, as `bounceWithCredit` plans it with the money in effect. */
export interface ReversalPlan {
  readonly credit: LotCreditReversal;
  readonly bounce: BounceReversal;
  /** Every invoice touched, ascending id, at its final state (each written once). */
  readonly invoices: readonly BouncedInvoice[];
  /** The one `payment_reversed` ledger delta. */
  readonly ledger: LedgerDelta;
}

/**
 * PAY-07 / BR-MNY-03 / BR-MNY-04 / OQ-126: the reversal of a payment whose money is in effect, pure: first the live credit
 * applications of its overpayment lot (newest first, OQ-62), then its allocations (exact reversal rows) and its lot (whole);
 * each invoice through the invoice machine once; one combined ledger delta. A live provisional allocation (a cheque whose money
 * never took effect) or sums that do not add up to the payment are INVALID_STATE.
 */
export function reversalPlan(input: {
  readonly amountMinor: bigint;
  readonly allocations: readonly PaymentAllocationFact[];
  readonly lots: readonly PaymentLotFact[];
  readonly applications: readonly LotApplicationFact[];
  readonly invoices: readonly ReopenedInvoice[];
}): Result<ReversalPlan, DomainError> {
  const planned = bounceWithCredit({ ...input, moneyInEffect: true });
  if (!planned.ok) return planned;
  const { credit, bounce, invoices, ledger } = planned.value;
  if (!ledger) return err(invalidState('A reversal moves the money the payment moved (BR-MNY-04)', 'not_in_effect'));
  return ok({ credit, bounce, invoices, ledger });
}

/** OQ-128 / RCT-06: why a receipt was cancelled, from its payment's state: a bounced cheque or a reversed payment. */
export type ReceiptCancelCause = 'cheque_bounced' | 'payment_reversed';

export function receiptCancelCause(
  receipt: ReceiptState,
  payment: PaymentState | undefined,
): ReceiptCancelCause | null {
  if (receipt !== 'cancelled') return null;
  if (payment === 'bounced') return 'cheque_bounced';
  if (payment === 'reversed') return 'payment_reversed';
  return null;
}
