/** Event types of the receivables context (ADR-0006, CLAUDE.md section 9). Payloads carry ids, dates and states only. */
export const COLLECTING_ENTITY_CHANGED = 'receivables.collecting-entity.changed.v1';

/** Change kinds carried by `collecting-entity.changed.v1`. */
export type CollectingEntityChange = 'created' | 'scheduled' | 'updated' | 'cancelled';

export interface CollectingEntityChangedPayload extends Record<string, unknown> {
  readonly collectingEntityId: string;
  readonly change: CollectingEntityChange;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
}

/** Invoice events (CLAUDE.md section 9): ids, dates, paise and states only; never a number, a name or a tax identifier. */
export const INVOICE_POSTED = 'receivables.invoice.posted.v1';
export const INVOICE_CANCELLED = 'receivables.invoice.cancelled.v1';
/** M3 (OQ-62): a settlement moved without a cancel or a post (a credit reversal); I5 reuses it for payments. */
/** I4 slice 5 (BIL-05): the run is accepted for posting; the worker posts its batches (internal, ADR-0006). */
export const INVOICE_RUN_POST_REQUESTED = 'receivables.invoice-run.post-requested.v1';
/** I4 slice 5 (BIL-05, D3): the run is posted (I4.md "Events"); ids, dates, counts and paise as digit strings. */
export const INVOICE_RUN_POSTED = 'receivables.invoice-run.posted.v1';
/** I4 slice 5 (D3, m14): the run failed with a stable code; its unposted items stay ready for a resume. */
export const INVOICE_RUN_FAILED = 'receivables.invoice-run.failed.v1';
/** I4 slice 5 (D3): a run awaits approval; Slice 6's scheduler emits it (the name and schema are fixed now). */
export const INVOICE_RUN_AWAITING_APPROVAL = 'receivables.invoice-run.awaiting-approval.v1';

export const INVOICE_SETTLEMENT_CHANGED = 'receivables.invoice.settlement-changed.v1';

export interface InvoiceSettlementChangedPayload extends Record<string, unknown> {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly state: 'posted' | 'partially_paid' | 'paid';
  readonly cause: 'credit_reversal';
  readonly amountPaidMinor: string;
  readonly amountDueMinor: string;
}

export interface InvoicePostedPayload extends Record<string, unknown> {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  readonly issueDate: string;
  readonly dueDate: string;
  readonly subtotalMinor: string;
  readonly taxMinor: string;
  readonly roundOffMinor: string;
  readonly totalMinor: string;
  readonly state: 'posted';
  /** M3 (additive): where the invoice came from, the credit the posting applied and what is still due. */
  readonly source?: 'ad_hoc' | 'opening' | 'recurring';
  readonly creditAppliedMinor?: string;
  readonly amountDueMinor?: string;
}

export interface InvoiceCancelledPayload extends Record<string, unknown> {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly totalMinor: string;
  readonly state: 'cancelled';
}

/** I4 slice 7 (BIL-13): a statement export was requested; the worker renders it. Ids and dates only (CLAUDE.md section 10). */
export const STATEMENT_REQUESTED = 'receivables.statement.requested.v1';

/**
 * I5 slice 2 (PAY-04, RCT-01, BR-PAY-08): a payment posted (offline success now; online and cheque later) and its receipt
 * issued. Ids, dates, modes, states and paise as digit strings only; never a number, a name, a reference or a token.
 * I6's paid-booking saga consumes `payment.succeeded.v1` unchanged.
 */
export const PAYMENT_SUCCEEDED = 'receivables.payment.succeeded.v1';
export const RECEIPT_ISSUED = 'receivables.receipt.issued.v1';

export interface PaymentSucceededPayload extends Record<string, unknown> {
  readonly paymentId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  readonly channel: 'offline' | 'online';
  readonly mode: string;
  readonly paymentDate: string;
  readonly amountMinor: string;
  readonly allocatedMinor: string;
  readonly advanceMinor: string;
  readonly allocations: readonly {
    readonly invoiceId: string;
    readonly amountMinor: string;
    readonly state: 'partially_paid' | 'paid';
  }[];
  readonly receiptId: string;
}

export interface ReceiptIssuedPayload extends Record<string, unknown> {
  readonly receiptId: string;
  readonly paymentId: string;
  readonly accountId: string;
  readonly state: 'issued' | 'provisional';
  readonly amountMinor: string;
  readonly issueDate: string;
}

/**
 * I5 slice 3 (PAY-05, RCT-06, E2E-04): a cheque bounced and its receipt was cancelled (the number kept). Ids, dates, states and
 * paise as digit strings only; never a receipt number, a cheque number, a bank, a reason or a name.
 */
export const CHEQUE_BOUNCED = 'receivables.cheque.bounced.v1';
export const RECEIPT_CANCELLED = 'receivables.receipt.cancelled.v1';

export interface ChequeBouncedPayload extends Record<string, unknown> {
  readonly paymentId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  /** The property-local day the bank returned the cheque, as staff recorded it. */
  readonly bouncedOn: string;
  readonly amountMinor: string;
  /** OQ-05: whether the cheque's money had taken effect (credit on receipt) and was reversed. */
  readonly moneyReversed: boolean;
  /** The allocations reversed and the advance lot reversed, paise. */
  readonly reversedMinor: string;
  readonly advanceReversedMinor: string;
  readonly invoices: readonly {
    readonly invoiceId: string;
    readonly amountMinor: string;
    readonly state: 'posted' | 'partially_paid';
  }[];
  readonly receiptId: string;
  /** OQ-103: the ad-hoc invoice of the bounce charge, when one was raised. */
  readonly bounceChargeInvoiceId: string | null;
}

export interface ReceiptCancelledPayload extends Record<string, unknown> {
  readonly receiptId: string;
  readonly paymentId: string;
  readonly accountId: string;
  readonly state: 'cancelled';
  readonly amountMinor: string;
  /** The property-local day of the cancellation (the posting day, ADR-0015 addendum E). */
  readonly cancelledOn: string;
  readonly cause: 'cheque_bounced';
}
