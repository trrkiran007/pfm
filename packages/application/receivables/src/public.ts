// Published interface of the receivables context (ADR-0005). Other contexts reach receivables only through this file.
// Queries and commands are added with the slices that need them (invoices from slice 2, statements from slice 7).
export type { CollectingEntityChange, CollectingEntityChangedPayload } from './events';
