import { defineStateMachine, domainError, err, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * ADR-0011 with Addenda A and B: payment state machines, one per kind of payment. A kind's states are the only states a
 * payment of that kind can be in. Creation sets the first state (online `initiated`; offline `success` or
 * `pending_confirmation`; cheque `received` or `pending_confirmation`); the machines hold transitions only. Anything else is
 * INVALID_STATE (409).
 */

/** PAY-01 to PAY-03: a gateway payment. Success only from a verified webhook or server verification (BR-PAY-01). */
export const ONLINE_PAYMENT_STATES = ['initiated', 'success', 'failed', 'reversed'] as const;
export type OnlinePaymentState = (typeof ONLINE_PAYMENT_STATES)[number];

export const onlinePaymentMachine = defineStateMachine<OnlinePaymentState>('payment.online', {
  initiated: ['success', 'failed'],
  success: ['reversed'],
  failed: [],
  reversed: [],
});

/** PAY-04: an offline payment other than a cheque. `rejected` is terminal and needs a reason (OQ-07). */
export const OFFLINE_PAYMENT_STATES = ['pending_confirmation', 'success', 'rejected', 'reversed'] as const;
export type OfflinePaymentState = (typeof OFFLINE_PAYMENT_STATES)[number];

export const offlinePaymentMachine = defineStateMachine<OfflinePaymentState>('payment.offline', {
  pending_confirmation: ['success', 'rejected'],
  success: ['reversed'],
  rejected: [],
  reversed: [],
});

/**
 * PAY-05 / BR-PAY-05: a cheque. `cleared` may be reversed under PAY-07 approval (OQ-07). A cheque declined while pending
 * confirmation is `rejected`, as for any offline payment (Addendum A, OQ-07).
 */
export const CHEQUE_PAYMENT_STATES = [
  'pending_confirmation',
  'received',
  'deposited',
  'cleared',
  'bounced',
  'rejected',
  'reversed',
] as const;
export type ChequePaymentState = (typeof CHEQUE_PAYMENT_STATES)[number];

export const chequePaymentMachine = defineStateMachine<ChequePaymentState>('payment.cheque', {
  pending_confirmation: ['received', 'rejected'],
  received: ['deposited'],
  deposited: ['cleared', 'bounced'],
  cleared: ['reversed'],
  bounced: [],
  rejected: [],
  reversed: [],
});

export type PaymentState = OnlinePaymentState | OfflinePaymentState | ChequePaymentState;

/**
 * Architect M3 (I5 slice 2 fix, OQ-67): the states of a payment that is not settled yet. While a payment of the property is
 * in one of them, its collecting entity cannot change (ENTITY_CHANGE_BLOCKED): the payment was recorded under that entity.
 */
export const UNSETTLED_PAYMENT_STATES = ['pending_confirmation', 'received', 'deposited', 'initiated'] as const;

/** The facts of a payment a decision needs: its channel, mode and state. */
export interface DecidablePayment {
  readonly channel: 'offline' | 'online';
  readonly mode: 'cash' | 'cheque' | 'bank_transfer' | 'upi' | 'demand_draft' | 'online';
  readonly state: PaymentState;
}

const notOnThisPath = (what: string): DomainError =>
  domainError('INVALID_STATE', `A ${what} payment is not confirmed or rejected on this path`);

/**
 * Architect m9 (ADR-0011): the state a staff decision (confirm or reject) moves a payment to, dispatched explicitly on its
 * channel and mode. Slice 2 decides offline non-cheque payments; the cheque path (slice 3) and the online path (slice 4) add
 * their own branch here without touching this one. Anything else is INVALID_STATE.
 */
export function decisionTransition(
  payment: DecidablePayment,
  decision: 'confirm' | 'reject',
): Result<OfflinePaymentState, DomainError> {
  if (payment.channel === 'online') return err(notOnThisPath('online'));
  if (payment.mode === 'cheque') return err(notOnThisPath('cheque'));
  if (!(OFFLINE_PAYMENT_STATES as readonly string[]).includes(payment.state))
    return err(domainError('INVALID_STATE', `An offline payment cannot be in ${payment.state}`));
  return offlinePaymentMachine.transition(
    payment.state as OfflinePaymentState,
    decision === 'confirm' ? 'success' : 'rejected',
  );
}
