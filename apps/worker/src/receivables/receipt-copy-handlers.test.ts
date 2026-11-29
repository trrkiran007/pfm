import { RECEIPT_REPRINT_RENDERED_V1, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it, vi } from 'vitest';
import { NOTIFICATION_ATTEMPTS, notificationAttempts } from '../bookings/notification-attempts';
import { ReceiptReprintRenderedNotificationHandler } from './receipt-copy-handlers';

/**
 * I5 slice 9 (RCT-07, RCT-05, OQ-161, BR-COM-04, ADR-0006): the worker hands a rendered copy to the receivables notifier
 * (receipt.reprint-rendered.v1, the notification budget), which delivers a re-send. Fix pass (R5): a requested copy is rendered by
 * the render queue (`receipt_copy`, src/render/processor-copies.test.ts), no longer by a domain-events handler. Payloads are parsed leniently (OQ-128); a
 * malformed one or an event without a property throws, so the queue retries and then dead-letters it.
 */
const ID = '0196f4e0-7777-7fff-8aaa-000000000009';
const EVENT = '0196f4e0-7777-7fff-8aaa-0000000000e9';
const envelope = (type: string, p: unknown, propertyId: string | null = ID): EventEnvelope =>
  ({
    id: EVENT,
    type,
    occurredAt: '2026-11-28T10:00:00.000Z',
    tenantId: ID,
    propertyId,
    aggregateId: ID,
    payload: p,
  }) as EventEnvelope;
const payload = { reprintId: ID, receiptId: ID, kind: 'resend' };

describe('RCT-07 the copy handlers', () => {
  it('RCT-05 / BR-COM-04: reprint-rendered.v1 goes to the notifier with the notification budget', async () => {
    const handleReprintRendered = vi.fn(async () => 'sent' as const);
    const h = new ReceiptReprintRenderedNotificationHandler({ handleReprintRendered });
    expect([h.eventType, h.attempts]).toEqual([RECEIPT_REPRINT_RENDERED_V1, NOTIFICATION_ATTEMPTS]);
    expect(notificationAttempts(RECEIPT_REPRINT_RENDERED_V1)).toBe(NOTIFICATION_ATTEMPTS);
    await h.handle(envelope(RECEIPT_REPRINT_RENDERED_V1, payload));
    expect(handleReprintRendered).toHaveBeenCalledWith({
      eventId: EVENT,
      tenantId: ID,
      propertyId: ID,
      payload: { reprintId: ID, receiptId: ID, kind: 'resend' },
    });
  });

  it('BR-COM-04: a malformed payload or an event without a property throws (retried, then dead-lettered)', async () => {
    const n = new ReceiptReprintRenderedNotificationHandler({ handleReprintRendered: vi.fn() });
    await expect(n.handle(envelope(RECEIPT_REPRINT_RENDERED_V1, { receiptId: ID }))).rejects.toThrow(/malformed/);
    await expect(n.handle(envelope(RECEIPT_REPRINT_RENDERED_V1, payload, null))).rejects.toThrow(/property/);
  });
});
