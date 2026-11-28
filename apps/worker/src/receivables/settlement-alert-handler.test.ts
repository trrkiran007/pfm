import { SETTLEMENT_UNMATCHED_V1, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';
import { SettlementUnmatchedAlertHandler } from './settlement-alert-handler';

/**
 * I5 slice 9 fix (PAY-11, coordinator default C6, NFR-13, ADR-0006): the unmatched alert of a settlement import leaves through the
 * outbox; this consumer hands receivables.settlement.unmatched.v1 to the alerter (which alerts once per event through the inbox).
 * A malformed payload or an event without a property throws (retried, then dead-lettered): never silently dropped.
 */
const ID = '0196f4e0-7777-7fff-8aaa-000000000009';
const EVENT = '0196f4e0-7777-7fff-8aaa-0000000000e9';
const envelope = (p: unknown, propertyId: string | null = ID): EventEnvelope =>
  ({
    id: EVENT,
    type: SETTLEMENT_UNMATCHED_V1,
    occurredAt: '2026-11-28T10:00:00.000Z',
    tenantId: ID,
    propertyId,
    aggregateId: ID,
    payload: p,
  }) as EventEnvelope;
const payload = {
  importId: ID,
  collectingEntityId: ID,
  flagged: 2,
  counts: { amountMismatch: 1, unknown: 0, missing: 1, duplicateLine: 0, nonPaymentEntry: 0 },
};

describe('PAY-11 C6 the settlement alert consumer', () => {
  it('C6: the event reaches the alerter with its ids and counts, under the default budget', async () => {
    const handle = vi.fn(async () => 'alerted' as const);
    const h = new SettlementUnmatchedAlertHandler({ handle });
    expect([h.eventType, h.consumer, h.attempts]).toEqual([
      SETTLEMENT_UNMATCHED_V1,
      'receivables.settlement-alerter',
      DEFAULT_EVENT_ATTEMPTS,
    ]);
    await h.handle(envelope(payload));
    expect(handle).toHaveBeenCalledWith({ eventId: EVENT, tenantId: ID, propertyId: ID, payload });
  });

  it('C6 / BR-COM-04: a malformed payload or an event without a property throws', async () => {
    const h = new SettlementUnmatchedAlertHandler({ handle: vi.fn() });
    await expect(h.handle(envelope({ ...payload, flagged: 'x' }))).rejects.toThrow(/malformed/);
    await expect(h.handle(envelope(payload, null))).rejects.toThrow(/property/);
  });
});
