import { INVOICE_CANCEL_RENDERER_CONSUMER, type InvoiceDocumentService } from '@propsquare/application-receivables';
import { INVOICE_CANCELLED_V1, InvoiceCancelledPayloadSchema, type EventEnvelope } from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';
import { untilNotInProgress } from './render-wait';

export { INVOICE_CANCEL_RENDERER_CONSUMER };

/**
 * O1 (OQ-93): the consumer of invoice.cancelled.v1. It re-renders the invoice PDF under the same key with the CANCELLED
 * watermark and the cancellation date. Its own retry budget (ADR-0006 default). The log line carries ids, the outcome and the
 * render time only (CLAUDE.md section 10).
 */
export class InvoiceCancelledPdfHandler implements EventHandler {
  readonly consumer = INVOICE_CANCEL_RENDERER_CONSUMER;
  readonly eventType = INVOICE_CANCELLED_V1;
  readonly attempts = DEFAULT_EVENT_ATTEMPTS;

  constructor(
    private readonly deps: {
      readonly service: Pick<InvoiceDocumentService, 'renderCancelled'>;
      readonly log: (line: Record<string, unknown>) => void;
    },
  ) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = InvoiceCancelledPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${INVOICE_CANCELLED_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error('an invoice event must name its property');
    const started = performance.now();
    const outcome = await untilNotInProgress(
      parsed.data.invoiceId,
      () =>
        this.deps.service.renderCancelled({
          tenantId: event.tenantId,
          propertyId: event.propertyId as string,
          invoiceId: parsed.data.invoiceId,
          eventId: event.id,
        }),
      'in_progress',
    );
    this.deps.log({
      msg: 'invoice pdf cancelled',
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      invoiceId: parsed.data.invoiceId,
      eventId: event.id,
      outcome,
      renderMs: Math.round(performance.now() - started),
    });
  }
}
