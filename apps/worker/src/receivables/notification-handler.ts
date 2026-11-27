import { RECEIVABLES_NOTIFIER_CONSUMER, type ReceivablesNotifier } from '@propsquare/application-receivables';
import {
  INVOICE_POSTED_V1,
  InvoicePostedPayloadSchema,
  parseEventPayloadLeniently,
  PAYMENT_SUCCEEDED_V1,
  PaymentSucceededPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { NOTIFICATION_ATTEMPTS } from '../bookings/notification-attempts';

/**
 * BIL-06 / OQ-12: the receivables notifier consumes invoice.posted.v1. The payload is parsed with its contract schema before the
 * use case sees it; a malformed payload throws, so the queue retries it and then dead-letters it (BR-COM-04).
 */
export class InvoicePostedNotificationHandler implements EventHandler {
  readonly consumer = RECEIVABLES_NOTIFIER_CONSUMER;
  readonly eventType = INVOICE_POSTED_V1;
  /** BR-COM-04: the notifier's own budget (3 retries, then failed with a dead letter). */
  readonly attempts = NOTIFICATION_ATTEMPTS;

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

/**
 * BR-PAY-03 (I5 slice 4): the receivables notifier consumes payment.succeeded.v1 to tell the payer of an online payment that
 * became advance credit. The payload is parsed leniently (OQ-128: unknown keys ignored, known fields checked); a malformed one
 * throws so the queue retries it and then dead-letters it (BR-COM-04).
 */
export class PaymentSucceededNotificationHandler implements EventHandler {
  readonly consumer = RECEIVABLES_NOTIFIER_CONSUMER;
  readonly eventType = PAYMENT_SUCCEEDED_V1;
  readonly attempts = NOTIFICATION_ATTEMPTS;

  constructor(private readonly notifier: Pick<ReceivablesNotifier, 'handlePaymentSucceeded'>) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = parseEventPayloadLeniently(PaymentSucceededPayloadSchema, event.payload);
    if (!parsed.success) throw new Error(`malformed ${PAYMENT_SUCCEEDED_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error('a payment event must name its property');
    await this.notifier.handlePaymentSucceeded({
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      payload: {
        paymentId: parsed.data.paymentId,
        channel: parsed.data.channel,
        advanceMinor: parsed.data.advanceMinor,
      },
    });
  }
}
