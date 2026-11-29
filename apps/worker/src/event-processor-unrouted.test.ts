import { describe, expect, it } from 'vitest';
import { EventDispatcher } from './dispatcher';
import { eventProcessor } from './event-processor';

/**
 * I5 slice 9 fix (coordinator default C9, ADR-0006, CLAUDE.md section 9: no silent drops): an event delivered to the domain-events
 * queue with no consumer of its type (a render-only event, or a consumer not deployed) is reported through `onUnrouted` with its
 * ids and type, never acknowledged without a trace. Ids only.
 */
const event = {
  id: '0196f4e0-7777-7fff-8aaa-0000000000e1',
  type: 'receivables.receipt.reprint-requested.v1',
  occurredAt: '2026-11-28T10:00:00.000Z',
  tenantId: '0196f4e0-7777-7fff-8aaa-0000000000a1',
  propertyId: '0196f4e0-7777-7fff-8aaa-0000000000b1',
  aggregateId: '0196f4e0-7777-7fff-8aaa-0000000000c1',
  payload: {
    reprintId: '0196f4e0-7777-7fff-8aaa-0000000000d1',
    receiptId: '0196f4e0-7777-7fff-8aaa-0000000000c1',
    kind: 'print',
  },
  traceparent: null,
};

describe('C9 an unrouted event is reported', () => {
  it('C9: an event of a type no consumer handles is reported with its ids and type only', async () => {
    const seen: Record<string, unknown>[] = [];
    const process = eventProcessor({
      dispatcher: new EventDispatcher(),
      onExhausted: async () => undefined,
      onUnrouted: (e) => void seen.push(e),
    });
    await process({ data: event, attemptsStarted: 1 });
    expect(seen).toEqual([
      { eventId: event.id, type: event.type, tenantId: event.tenantId, propertyId: event.propertyId },
    ]);
  });
});
