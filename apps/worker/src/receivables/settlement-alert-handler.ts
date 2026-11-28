import {
  SETTLEMENT_ALERT_CONSUMER,
  type SettlementUnmatchedAlerter,
  type SettlementUnmatchedPayload,
} from '@propsquare/application-receivables';
import {
  parseEventPayloadLeniently,
  SETTLEMENT_UNMATCHED_V1,
  SettlementUnmatchedPayloadSchema,
  type EventEnvelope,
} from '@propsquare/contracts';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';
import type { EventHandler } from '../dispatcher';

/**
 * I5 slice 9 fix (PAY-11, coordinator default C6, NFR-13, ADR-0006): the unmatched alert of a settlement import leaves through the
 * outbox (written with the import), so a crash after the commit cannot lose it; this consumer hands the event to the alerter,
 * which alerts once per event (inbox). A malformed payload or an event without a property throws: retried, then dead-lettered.
 */
export class SettlementUnmatchedAlertHandler implements EventHandler {
  readonly consumer = SETTLEMENT_ALERT_CONSUMER;
  readonly eventType = SETTLEMENT_UNMATCHED_V1;
  readonly attempts = DEFAULT_EVENT_ATTEMPTS;

  constructor(private readonly alerter: Pick<SettlementUnmatchedAlerter, 'handle'>) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = parseEventPayloadLeniently(SettlementUnmatchedPayloadSchema, event.payload);
    if (!parsed.success) throw new Error(`malformed ${SETTLEMENT_UNMATCHED_V1} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error('a settlement alert event must name its property');
    await this.alerter.handle({
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      payload: parsed.data as SettlementUnmatchedPayload,
    });
  }
}
