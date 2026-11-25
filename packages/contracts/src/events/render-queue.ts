import { z } from '../zod';
import { UuidSchema } from '../common';
import type { EventEnvelope } from './envelope';
import { INVOICE_CANCELLED_V1, INVOICE_POSTED_V1, STATEMENT_REQUESTED_V1 } from './receivables';

/**
 * BIL-07 / BIL-13 (ADR-0006, I5 slice 0): the dedicated render queue. A render request is derived from an outbox event by the
 * relay path, so it leaves through the same outbox row as the event (no dual write). The job carries ids and a kind only:
 * never a document number, a name, a tax identifier or any rendered content (ADR-0008, CLAUDE.md section 7).
 */
export const RENDER_QUEUE = 'receivables-render';

export const RENDER_KINDS = ['invoice_posted', 'invoice_cancelled', 'statement'] as const;

export const RenderRequestSchema = z
  .object({
    kind: z.enum(RENDER_KINDS),
    tenantId: UuidSchema,
    propertyId: UuidSchema,
    /** The invoice id for the invoice kinds, the statement export id for `statement`. */
    subjectId: UuidSchema,
    /** The outbox event that asked for the render; the job id and the inbox key of the render. */
    eventId: UuidSchema,
  })
  .strict();
export type RenderRequest = z.infer<typeof RenderRequestSchema>;

/**
 * The render request of an outbox event, or null when the event renders no document. Pure: it reads the envelope and the
 * ids of its payload; the payload is validated by the event's own schema on the consumer side.
 */
export function renderRequestFor(event: EventEnvelope): RenderRequest | null {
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
    default:
      return null;
  }
}

/** The event types that also go to the render queue (the relay enqueues one render job for each). */
export const RENDER_TRIGGER_TYPES: readonly string[] = [INVOICE_POSTED_V1, INVOICE_CANCELLED_V1, STATEMENT_REQUESTED_V1];
