import { compareLocalDate, defineStateMachine, type LocalDate } from '@propsquare/shared-kernel';

/**
 * ADR-0011 invoice settlement states. `overdue` is not a state: it is computed by isOverdue (BR-BIL-06, BIL-09). A
 * payment or a credit application moves an invoice forward; a reversal moves it back (ADR-0011 addendum B).
 */
export const INVOICE_STATES = ['draft', 'posted', 'partially_paid', 'paid', 'cancelled'] as const;
export type InvoiceState = (typeof INVOICE_STATES)[number];

export const invoiceMachine = defineStateMachine<InvoiceState>('invoice', {
  draft: ['posted'],
  posted: ['partially_paid', 'paid', 'cancelled'],
  partially_paid: ['paid', 'posted'],
  paid: ['partially_paid', 'posted'],
  cancelled: [],
});

/**
 * BR-BIL-06: overdue from the start of the day after the due date, in the property's day, while the invoice is posted or
 * partially paid. Pure: no job flips it and it is never stored.
 */
export function isOverdue(dueDate: LocalDate, today: LocalDate, state: InvoiceState): boolean {
  return (state === 'posted' || state === 'partially_paid') && compareLocalDate(today, dueDate) > 0;
}
