import { GATEWAY_WEBHOOK_CONSUMER } from '@propsquare/application-receivables';
import {
  GATEWAY_EVENT_RECEIVED_V1,
  GatewayEventReceivedPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';

/** What the backstop needs of the online payment system entry (built in the composition root). */
export interface StoredGatewayEventApplier {
  applyStoredEvent(tenantId: string, propertyId: string, gatewayEventRowId: string, requestId: string): Promise<string>;
}

/**
 * I5 slice 4 fix pass (OQ-143, NFR-13; ADR-0006, ADR-0016 as reworked): the backstop of the Razorpay webhook. The webhook stores
 * each verified event with receivables.gateway-event.received.v1 in one transaction and answers 200; it applies the event inline
 * when it can. This consumer applies it otherwise, through the same application (the event row locked, its processed time
 * re-read, one inbox row per event), so an event applied inline is a duplicate here. The payload is strict (ids only); a
 * malformed one, an event without a property or a transient refusal throws, so the queue retries with backoff and dead-letters
 * it with an alert (ADR-0006); the sweep alerts an event left unprocessed (NFR-13).
 */
export class GatewayEventReceivedHandler implements EventHandler {
  readonly consumer = GATEWAY_WEBHOOK_CONSUMER;
  readonly eventType = GATEWAY_EVENT_RECEIVED_V1;
  readonly attempts = DEFAULT_EVENT_ATTEMPTS;

  constructor(private readonly applier: StoredGatewayEventApplier) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = GatewayEventReceivedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${GATEWAY_EVENT_RECEIVED_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error('a gateway event must name its property');
    await this.applier.applyStoredEvent(
      event.tenantId,
      event.propertyId,
      parsed.data.gatewayEventRowId,
      `backstop:${event.id}`,
    );
  }
}
