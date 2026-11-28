import {
  RECEIVABLES_NOTIFIER_CONSUMER,
  RECEIPT_REPRINT_RENDER_CONSUMER,
  type ReceiptDocumentService,
  type ReceivablesNotifier,
} from '@propsquare/application-receivables';
import {
  parseEventPayloadLeniently,
  RECEIPT_REPRINT_RENDERED_V1,
  RECEIPT_REPRINT_REQUESTED_V1,
  ReceiptReprintRenderedPayloadSchema,
  ReceiptReprintRequestedPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { DEFAULT_EVENT_ATTEMPTS, NOTIFICATION_ATTEMPTS } from '../bookings/notification-attempts';

/**
 * I5 slice 9 (RCT-07, OQ-161, ADR-0006): a requested duplicate copy of a receipt is rendered by the receipt document use case from
 * the facts persisted at the first render, marked "Duplicate", under its own key (idempotent through its inbox). The copy goes
 * through the domain-events queue, not the render queue, whose kinds are pinned (a copy has no 60-second target). A malformed
 * payload throws, so the queue retries it and then dead-letters it.
 */
export class ReceiptReprintRequestedHandler implements EventHandler {
  readonly consumer = RECEIPT_REPRINT_RENDER_CONSUMER;
  readonly eventType = RECEIPT_REPRINT_REQUESTED_V1;
  readonly attempts = DEFAULT_EVENT_ATTEMPTS;

  constructor(private readonly receipts: Pick<ReceiptDocumentService, 'renderReprint'>) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = parseEventPayloadLeniently(ReceiptReprintRequestedPayloadSchema, event.payload);
    if (!parsed.success) throw new Error(`malformed ${RECEIPT_REPRINT_REQUESTED_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error('a receipt copy event must name its property');
    await this.receipts.renderReprint({
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      reprintId: parsed.data.reprintId,
      eventId: event.id,
    });
  }
}

/** I5 slice 9 (RCT-07, RCT-05, BR-COM-04): a rendered copy goes to the notifier, which delivers a re-send to the payer. */
export class ReceiptReprintRenderedNotificationHandler implements EventHandler {
  readonly consumer = RECEIVABLES_NOTIFIER_CONSUMER;
  readonly eventType = RECEIPT_REPRINT_RENDERED_V1;
  readonly attempts = NOTIFICATION_ATTEMPTS;

  constructor(private readonly notifier: Pick<ReceivablesNotifier, 'handleReprintRendered'>) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = parseEventPayloadLeniently(ReceiptReprintRenderedPayloadSchema, event.payload);
    if (!parsed.success) throw new Error(`malformed ${RECEIPT_REPRINT_RENDERED_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error('a receipt copy event must name its property');
    await this.notifier.handleReprintRendered({
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      payload: { reprintId: parsed.data.reprintId, receiptId: parsed.data.receiptId, kind: parsed.data.kind },
    });
  }
}
