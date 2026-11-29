import { z } from '../zod';
import { UuidSchema } from '../common';
import type { EventEnvelope } from './envelope';
import {
  INVOICE_CANCELLED_V1,
  INVOICE_POSTED_V1,
  RECEIPT_CANCELLED_V1,
  RECEIPT_ISSUED_V1,
  STATEMENT_REQUESTED_V1,
} from './receivables';
import { RECEIPT_REPRINT_REQUESTED_V1 } from './receivables-p1';

/**
 * BIL-07 / BIL-13 (ADR-0006, I5 slice 0): the dedicated render queue. A render request is derived from an outbox event by the
 * relay path, so it leaves through the same outbox row as the event (no dual write). The job carries ids and a kind only:
 * never a document number, a name, a tax identifier or any rendered content (ADR-0008, CLAUDE.md section 7).
 */
export const RENDER_QUEUE = 'receivables-render';

/**
 * I5 slice 6 (RCT-01, RCT-06, OQ-128): `receipt_issued` (a receipt issued, provisional or final, so a cheque clearing renders
 * again) and `receipt_cancelled`, appended. The processor renders the receipt's current state, never the event's.
 */
export const RENDER_KINDS = [
  'invoice_posted',
  'invoice_cancelled',
  'statement',
  'receipt_issued',
  'receipt_cancelled',
  // I5 slice 9 fix (RCT-07, owner ruling R5): a duplicate copy of a receipt, its own kind so it queues behind every first render
  // (a lower BullMQ priority) with at most one in flight; its subject is the copy (receipt_reprint id). Appended.
  'receipt_copy',
] as const;

/**
 * R5: the BullMQ priority of a render kind. No priority (undefined) is served before any prioritised job, so every first render
 * goes before a queued copy, however many copies wait.
 */
export const RENDER_PRIORITY: Readonly<Partial<Record<(typeof RENDER_KINDS)[number], number>>> = { receipt_copy: 10 };

/** A W3C trace context `traceparent` (version 00): the trace id and parent span id of the outbox event (CLAUDE.md section 10). */
export const W3C_TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

export const RenderRequestSchema = z
  .object({
    kind: z.enum(RENDER_KINDS),
    tenantId: UuidSchema,
    propertyId: UuidSchema,
    /**
     * The invoice id for the invoice kinds, the statement export id for `statement`, the receipt id for the receipt kinds, the copy
     * (receipt_reprint) id for `receipt_copy`.
     */
    subjectId: UuidSchema,
    /** The outbox event that asked for the render; the job id and the inbox key of the render. */
    eventId: UuidSchema,
    /** I5 slice 0 fix F7 (additive): the event's W3C traceparent, so the render continues its trace. Optional. */
    traceparent: z.string().regex(W3C_TRACEPARENT).optional(),
  })
  .strict();
export type RenderRequest = z.infer<typeof RenderRequestSchema>;

/**
 * The render request of an outbox event, or null when the event renders no document. Pure: it reads the envelope and the
 * ids of its payload; the payload is validated by the event's own schema on the consumer side.
 */
export function renderRequestFor(event: EventEnvelope): RenderRequest | null {
  const request = requestOf(event);
  if (request === null) return null;
  // F7: a traceparent that is not a W3C value is dropped, never allowed to fail the render.
  const traceparent = event.traceparent;
  return traceparent !== null && W3C_TRACEPARENT.test(traceparent) ? { ...request, traceparent } : request;
}

function requestOf(event: EventEnvelope): RenderRequest | null {
  if (event.propertyId === null) return null;
  const base = { tenantId: event.tenantId, propertyId: event.propertyId, eventId: event.id };
  const payload = event.payload;
  switch (event.type) {
    case INVOICE_POSTED_V1:
      return typeof payload.invoiceId === 'string'
        ? { ...base, kind: 'invoice_posted', subjectId: payload.invoiceId }
        : null;
    case INVOICE_CANCELLED_V1:
      return typeof payload.invoiceId === 'string'
        ? { ...base, kind: 'invoice_cancelled', subjectId: payload.invoiceId }
        : null;
    case STATEMENT_REQUESTED_V1:
      return typeof payload.statementExportId === 'string'
        ? { ...base, kind: 'statement', subjectId: payload.statementExportId }
        : null;
    case RECEIPT_ISSUED_V1:
      return typeof payload.receiptId === 'string'
        ? { ...base, kind: 'receipt_issued', subjectId: payload.receiptId }
        : null;
    case RECEIPT_CANCELLED_V1:
      return typeof payload.receiptId === 'string'
        ? { ...base, kind: 'receipt_cancelled', subjectId: payload.receiptId }
        : null;
    case RECEIPT_REPRINT_REQUESTED_V1:
      return typeof payload.reprintId === 'string'
        ? { ...base, kind: 'receipt_copy', subjectId: payload.reprintId }
        : null;
    default:
      return null;
  }
}
