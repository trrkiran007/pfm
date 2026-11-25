// Published interface of the receivables context (ADR-0005). Other contexts reach receivables only through this file.
// Queries and commands are added with the slices that need them (invoices from slice 2, statements from slice 7).
export type { CollectingEntityChange, CollectingEntityChangedPayload } from './events';
// m5 (PRP-07): the unit detail's published query of receivables (batched by unit ids).
export { UnitInvoiceQuery, type UnitInvoicesPage, type UnitInvoiceView } from './unit-invoices';
