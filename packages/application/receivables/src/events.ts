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
  readonly source?: 'ad_hoc' | 'opening';
  readonly creditAppliedMinor?: string;
  readonly amountDueMinor?: string;
}

export interface InvoiceCancelledPayload extends Record<string, unknown> {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly totalMinor: string;
  readonly state: 'cancelled';
}
