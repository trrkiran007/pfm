import { RECEIPT_RENDERED_V1, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it, vi } from 'vitest';
import { NOTIFICATION_ATTEMPTS, notificationAttempts } from '../bookings/notification-attempts';
import { ReceiptRenderedNotificationHandler } from './notification-handler';

/**
 * I5 slice 6 (RCT-05, OQ-12, OQ-108, OQ-128, BR-COM-04): the worker hands receipt.rendered.v1 to the receivables notifier,
 * which delivers the receipt to the payer. Parsed leniently (unknown keys ignored, known fields checked); a malformed payload
 * throws so the queue retries and then dead-letters it. The notification budget applies.
 */
const ID = '0196f4e0-7777-7fff-8aaa-000000000001';
const payload = {
  receiptId: ID,
  paymentId: ID,
  accountId: ID,
  state: 'issued',
  receiptVersion: 2,
  templateVersion: null,
};
const envelope = (p: unknown, propertyId: string | null = ID): EventEnvelope =>
  ({
    id: '0196f4e0-7777-7fff-8aaa-0000000000e1',
    type: RECEIPT_RENDERED_V1,
    occurredAt: '2026-11-27T10:00:00.000Z',
    tenantId: ID,
    propertyId,
    aggregateId: ID,
    payload: p,
  }) as EventEnvelope;

describe('RCT-05 the receipt.rendered.v1 notification handler', () => {
  it('RCT-05 / BR-COM-04: consumes receipt.rendered.v1 with the notification budget and passes ids and the version', async () => {
    const handleReceiptRendered = vi.fn(async () => 'sent' as const);
    const h = new ReceiptRenderedNotificationHandler({ handleReceiptRendered });
    expect([h.eventType, h.attempts]).toEqual([RECEIPT_RENDERED_V1, NOTIFICATION_ATTEMPTS]);
    expect(notificationAttempts(RECEIPT_RENDERED_V1)).toBe(NOTIFICATION_ATTEMPTS);
    await h.handle(envelope({ ...payload, laterField: 'ignored' }));
    expect(handleReceiptRendered).toHaveBeenCalledWith({
      eventId: '0196f4e0-7777-7fff-8aaa-0000000000e1',
      tenantId: ID,
      propertyId: ID,
      payload: { receiptId: ID, paymentId: ID, accountId: ID, state: 'issued', receiptVersion: 2 },
    });
  });

  it('BR-COM-04: a malformed payload or an event without a property throws (retried, then dead-lettered)', async () => {
    const h = new ReceiptRenderedNotificationHandler({ handleReceiptRendered: vi.fn() });
    await expect(h.handle(envelope({ ...payload, receiptVersion: 0 }))).rejects.toThrow(/malformed/);
    await expect(h.handle(envelope(payload, null))).rejects.toThrow(/property/);
  });
});
