import { INVOICE_PDF_CONSUMER, type InvoiceDocumentService } from '@propsquare/application-receivables';
import { INVOICE_POSTED_V1, InvoicePostedPayloadSchema, type EventEnvelope } from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { untilNotInProgress } from './render-wait';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';

export { INVOICE_PDF_CONSUMER };

/**
 * BIL-07: the PDF consumer of invoice.posted.v1 (all sources). Its own retry budget (ADR-0006 default, 5 attempts), kept apart
 * from the notifier's, so exhausting one never touches the other. The log line carries ids, the outcome and the render time
 * only (CLAUDE.md section 10).
 */
export class InvoicePdfHandler implements EventHandler {
  readonly consumer = INVOICE_PDF_CONSUMER;
  readonly eventType = INVOICE_POSTED_V1;
  readonly attempts = DEFAULT_EVENT_ATTEMPTS;

  constructor(
    private readonly deps: {
      readonly service: Pick<InvoiceDocumentService, 'renderPosted'>;
      readonly log: (line: Record<string, unknown>) => void;
    },
  ) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = InvoicePostedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${INVOICE_POSTED_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error('an invoice event must name its property');
    const started = performance.now();
    const outcome = await untilNotInProgress(
      parsed.data.invoiceId,
      () =>
        this.deps.service.renderPosted({
          tenantId: event.tenantId,
          propertyId: event.propertyId as string,
          invoiceId: parsed.data.invoiceId,
          eventId: event.id,
        }),
      'in_progress',
    );
    this.deps.log({
      msg: 'invoice pdf',
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      invoiceId: parsed.data.invoiceId,
      eventId: event.id,
      outcome,
      renderMs: Math.round(performance.now() - started),
    });
  }
}
