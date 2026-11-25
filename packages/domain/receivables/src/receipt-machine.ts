import { defineStateMachine } from '@propsquare/shared-kernel';

/**
 * ADR-0011 Addendum A (OQ-06): one receipt per payment (BR-PAY-08), with its number kept whatever its state. `provisional` is the
 * receipt of a cheque received but not cleared (BR-PAY-05, "Subject to Realisation"). `cancelled` is terminal.
 */
export const RECEIPT_STATES = ['provisional', 'issued', 'cancelled'] as const;
export type ReceiptState = (typeof RECEIPT_STATES)[number];

export const receiptMachine = defineStateMachine<ReceiptState>('receipt', {
  provisional: ['issued', 'cancelled'],
  issued: ['cancelled'],
  cancelled: [],
});
