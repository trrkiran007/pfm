import { defineStateMachine } from '@propsquare/shared-kernel';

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
