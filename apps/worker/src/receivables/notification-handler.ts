import { INVOICE_POSTED_V1, InvoicePostedPayloadSchema, type EventEnvelope } from '@propsquare/contracts';
import type { ReceivablesNotifier } from '@propsquare/application-receivables';
import type { EventHandler } from '../dispatcher';
import { RECEIVABLES_NOTIFIER_CONSUMER } from '@propsquare/application-receivables';

/**
 * BIL-06 / OQ-12: the receivables notifier consumes invoice.posted.v1. The payload is parsed with its contract schema before the
 * use case sees it; a malformed payload throws, so the queue retries it and then dead-letters it (BR-COM-04).
 */
export class InvoicePostedNotificationHandler implements EventHandler {
  readonly consumer = RECEIVABLES_NOTIFIER_CONSUMER;
  readonly eventType = INVOICE_POSTED_V1;

  constructor(private readonly notifier: Pick<ReceivablesNotifier, 'handleInvoicePosted'>) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = InvoicePostedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${INVOICE_POSTED_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error('an invoice event must name its property');
    await this.notifier.handleInvoicePosted({
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      payload: { invoiceId: parsed.data.invoiceId },
    });
  }
}
