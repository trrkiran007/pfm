import { RECEIVABLES_NOTIFIER_CONSUMER, type ReceivablesNotifier } from '@propsquare/application-receivables';
import {
  parseEventPayloadLeniently,
  RECEIPT_REPRINT_RENDERED_V1,
  ReceiptReprintRenderedPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { NOTIFICATION_ATTEMPTS } from '../bookings/notification-attempts';

// I5 slice 9 fix (owner ruling R5): a requested copy is rendered by the render queue (`receipt_copy`, src/render/processor.ts) at a
// lower priority with at most one in flight, no longer by a domain-events handler.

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
