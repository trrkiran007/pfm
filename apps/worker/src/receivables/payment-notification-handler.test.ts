import { PAYMENT_SUCCEEDED_V1, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { NOTIFICATION_ATTEMPTS } from '../bookings/notification-attempts';
import { PaymentSucceededNotificationHandler } from './notification-handler';

/**
 * I5 slice 4 (BR-PAY-03, OQ-12, OQ-128, BR-COM-04): the worker hands payment.succeeded.v1 to the receivables notifier, which
 * tells the payer of an online payment that became advance. The payload is parsed leniently (unknown keys ignored, known fields
 * checked); a malformed one throws so the queue retries and then dead-letters it.
 */
const ID = '0196f4e0-7777-7fff-8aaa-000000000001';
const payload = {
  paymentId: ID,
  accountId: ID,
  collectingEntityId: ID,
  channel: 'online',
  mode: 'online',
  paymentDate: '2026-11-27',
  amountMinor: '118000',
  allocatedMinor: '0',
  advanceMinor: '118000',
  allocations: [],
  receiptId: ID,
  realisation: 'final',
  postedOn: '2026-11-27',
};
const envelope = (p: unknown, propertyId: string | null = ID): EventEnvelope =>
  ({
    id: '0196f4e0-7777-7fff-8aaa-0000000000e1',
    type: PAYMENT_SUCCEEDED_V1,
    occurredAt: '2026-11-27T10:00:00.000Z',
    tenantId: ID,
    propertyId,
    aggregateId: ID,
    payload: p,
  }) as EventEnvelope;

describe('BR-PAY-03 the payment.succeeded.v1 notification handler', () => {
  it('BR-PAY-03 / BR-COM-04: it consumes payment.succeeded.v1 as the receivables notifier, with the notification budget', () => {
    const h = new PaymentSucceededNotificationHandler({ handlePaymentSucceeded: async () => 'sent' });
    expect([h.eventType, h.consumer, h.attempts]).toEqual([
      PAYMENT_SUCCEEDED_V1,
      'receivables.notifier',
      NOTIFICATION_ATTEMPTS,
    ]);
  });

  it('BR-PAY-03 / OQ-128: the notifier gets the event id, scope and the paise it needs; an unknown key is ignored', async () => {
    const calls: unknown[] = [];
    const h = new PaymentSucceededNotificationHandler({ handlePaymentSucceeded: async (i) => (calls.push(i), 'sent') });
    await h.handle(envelope({ ...payload, futureField: 1 }));
    expect(calls).toEqual([
      {
        eventId: '0196f4e0-7777-7fff-8aaa-0000000000e1',
        tenantId: ID,
        propertyId: ID,
        payload: { paymentId: ID, channel: 'online', advanceMinor: '118000' },
      },
    ]);
  });

  it('BR-COM-04: a malformed payload or an event without a property throws (retried, then dead-lettered)', async () => {
    const h = new PaymentSucceededNotificationHandler({ handlePaymentSucceeded: async () => 'sent' });
    await expect(h.handle(envelope({ ...payload, advanceMinor: -1 }))).rejects.toThrow(/malformed/);
    await expect(h.handle(envelope(payload, null))).rejects.toThrow(/property/);
  });
});
