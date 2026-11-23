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
}

export interface InvoiceCancelledPayload extends Record<string, unknown> {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly totalMinor: string;
  readonly state: 'cancelled';
}
