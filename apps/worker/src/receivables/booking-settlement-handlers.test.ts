import type { BookingSettlementEvent } from '@propsquare/application-receivables';
import type { EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { bookingSettlementHandlers } from './booking-settlement-handlers';

/**
 * I6 slice 6 fix pass, worker. F2 (owner ruling R26, OQ-281): the add-to-invoice due date is reckoned from the property-local
 * day of the decision event, so the handler hands the envelope's occurredAt to the settlement (never the consumer's run day).
 * Synthetic ids.
 */
const T = '0196f4e0-7777-7fff-8aaa-0000000006a1';
const P = '0196f4e0-7777-7fff-8aaa-0000000006a2';
const ID = '0196f4e0-7777-7fff-8aaa-0000000006a3';
const OCCURRED = '2026-11-30T19:00:00.000Z';

describe('R26 / OQ-281 the settlement handler carries the decision time', () => {
  it.each(['bookings.booking.rejected.v1', 'bookings.booking.expired.v1'])(
    'R26: %s reaches the settlement with the envelope occurredAt',
    async (type) => {
      const seen: BookingSettlementEvent[] = [];
      const handler = bookingSettlementHandlers({
        handle: async (e) => {
          seen.push(e);
          return 'ignored';
        },
      }).find((h) => h.eventType === type);
      const payload = {
        bookingId: ID,
        amenityId: ID,
        memberId: ID,
        unitId: null,
        startsAt: '2026-12-05T04:30:00.000Z',
        endsAt: '2026-12-05T05:30:00.000Z',
        headCount: 1,
        status: type.endsWith('rejected.v1') ? 'rejected' : 'expired',
        createdByKind: 'staff',
        cancelInitiator: null,
        refundMinor: '0',
      };
      await handler!.handle({
        id: '0196f4e0-7777-7fff-8aaa-0000000006e9',
        type,
        occurredAt: OCCURRED,
        tenantId: T,
        propertyId: P,
        aggregateId: ID,
        payload,
      } as unknown as EventEnvelope);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.occurredAt).toBe(OCCURRED);
    },
  );
});
