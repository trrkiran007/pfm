import {
  DEPOSIT_RELEASE_CONSUMER,
  DEPOSIT_RELEASED_EVENT,
  type DepositReleases,
} from '@propsquare/application-receivables';
import { BOOKINGS_EVENT_SCHEMAS, parseEventPayloadLeniently, type EventEnvelope } from '@propsquare/contracts';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';
import type { EventHandler } from '../dispatcher';

type Releases = Pick<DepositReleases, 'handle'>;

/**
 * I6 slice 8 (BKG-12, OQ-220, OQ-225, R13, ADR-0006): Receivables' consumer of `bookings.deposit.released.v1`. The payload is parsed
 * leniently with the bookings registry schema; a malformed one or one without a property throws (retried, then dead-lettered). A
 * release that arrives before its booking charge was settled throws `DepositReleaseNotReady` inside the use case and is retried.
 */
export function depositReleaseHandlers(releases: Releases): EventHandler[] {
  return [
    {
      consumer: DEPOSIT_RELEASE_CONSUMER,
      eventType: DEPOSIT_RELEASED_EVENT,
      attempts: DEFAULT_EVENT_ATTEMPTS,
      async handle(event: EventEnvelope) {
        const schema = BOOKINGS_EVENT_SCHEMAS[DEPOSIT_RELEASED_EVENT];
        const parsed = schema ? parseEventPayloadLeniently(schema, event.payload) : null;
        if (!parsed?.success) throw new Error(`malformed ${DEPOSIT_RELEASED_EVENT} payload for event ${event.id}`);
        if (event.propertyId === null) throw new Error(`event ${event.id} of ${event.type} must name its property`);
        await releases.handle({
          eventId: event.id,
          tenantId: event.tenantId,
          propertyId: event.propertyId,
          payload: parsed.data as Record<string, unknown>,
        });
      },
    },
  ];
}
