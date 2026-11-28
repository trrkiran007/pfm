import { RECEIPT_REPRINT_RENDERED_V1, RECEIPT_REPRINT_REQUESTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_EVENT_ATTEMPTS, NOTIFICATION_ATTEMPTS, notificationAttempts } from '../bookings/notification-attempts';
import { ReceiptReprintRenderedNotificationHandler, ReceiptReprintRequestedHandler } from './receipt-copy-handlers';

/**
 * I5 slice 9 (RCT-07, RCT-05, OQ-161, BR-COM-04, ADR-0006): the worker renders a requested duplicate copy of a receipt
 * (receipt.reprint-requested.v1, the default budget of 5 attempts) and hands a rendered copy to the receivables notifier
 * (receipt.reprint-rendered.v1, the notification budget), which delivers a re-send. Payloads are parsed leniently (OQ-128); a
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
  it('RCT-07: reprint-requested.v1 renders the copy named, with the default budget', async () => {
    const renderReprint = vi.fn(async () => 'rendered' as const);
    const h = new ReceiptReprintRequestedHandler({ renderReprint });
    expect([h.eventType, h.attempts]).toEqual([RECEIPT_REPRINT_REQUESTED_V1, DEFAULT_EVENT_ATTEMPTS]);
    await h.handle(envelope(RECEIPT_REPRINT_REQUESTED_V1, { ...payload, later: 'ignored' }));
    expect(renderReprint).toHaveBeenCalledWith({ tenantId: ID, propertyId: ID, reprintId: ID, eventId: EVENT });
  });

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
    const r = new ReceiptReprintRequestedHandler({ renderReprint: vi.fn() });
    await expect(r.handle(envelope(RECEIPT_REPRINT_REQUESTED_V1, { ...payload, kind: 'fax' }))).rejects.toThrow(
      /malformed/,
    );
    await expect(r.handle(envelope(RECEIPT_REPRINT_REQUESTED_V1, payload, null))).rejects.toThrow(/property/);
    const n = new ReceiptReprintRenderedNotificationHandler({ handleReprintRendered: vi.fn() });
    await expect(n.handle(envelope(RECEIPT_REPRINT_RENDERED_V1, { receiptId: ID }))).rejects.toThrow(/malformed/);
  });
});
