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
/** I4 slice 5 (BIL-05): the run is posted; ids, counts and paise as digit strings, for the notifier of Slice 6. */
export const INVOICE_RUN_COMPLETED = 'receivables.invoice-run.completed.v1';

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
