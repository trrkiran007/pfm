import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BOOKING_UNPLACED_NOTICE_CONSUMER } from '@propsquare/application-bookings';
import { BOOKING_SETTLEMENT_CONSUMER } from '@propsquare/application-receivables';
import type { EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { buildDispatcher, type WorkerDeps } from '../composition/build';
import { bookingSettlementHandlers, PAID_BOOKING_SETTLEMENT_EVENTS } from '../receivables/booking-settlement-handlers';
import { NOTIFICATION_ATTEMPTS } from './notification-attempts';
import { bookingUnplacedNoticeHandlers } from './payment-saga-handlers';

/**
 * I6 slice 4 fix pass, worker. F8 (architect m7): Receivables' consumer of the Bookings decisions lives in the receivables
 * presentation (apps/worker/src/receivables), so the bookings presentation imports no receivables application package. F12
 * (BKG-10): the payer's unplaced notice is consumed from the committed `bookings.booking.payment-unplaced.v1` (notification
 * retry budget), registered with the saga only. Synthetic ids.
 */
const T = '0196f4e0-7777-7fff-8aaa-0000000005a1';
const P = '0196f4e0-7777-7fff-8aaa-0000000005a2';
const ID = '0196f4e0-7777-7fff-8aaa-0000000005a3';
const UNPLACED = 'bookings.booking.payment-unplaced.v1';
const envelope = (type: string, payload: unknown, propertyId: string | null = P): EventEnvelope =>
  ({
    id: '0196f4e0-7777-7fff-8aaa-0000000005e9',
    type,
    occurredAt: '2026-12-02T10:00:00.000Z',
    tenantId: T,
    propertyId,
    aggregateId: ID,
    payload,
  }) as EventEnvelope;
const unplaced = {
  bookingId: ID,
  amenityId: ID,
  memberId: ID,
  unitId: null,
  accountId: ID,
  paymentId: ID,
  amountMinor: '677000',
  bookingStatus: 'expired',
  outcome: 'slot_taken',
};

describe('F8 (architect m7) the settlement handlers live in the receivables presentation', () => {
  it('F8: bookingSettlementHandlers is served from apps/worker/src/receivables, one handler per decision type', () => {
    const handlers = bookingSettlementHandlers({ handle: async () => 'ignored' });
    expect(handlers.map((h) => [h.eventType, h.consumer])).toEqual(
      PAID_BOOKING_SETTLEMENT_EVENTS.map((t) => [t, BOOKING_SETTLEMENT_CONSUMER]),
    );
  });

  it('F8: the bookings presentation imports no receivables application package', () => {
    const source = readFileSync(join(__dirname, 'payment-saga-handlers.ts'), 'utf8');
    expect(source).not.toMatch(/@propsquare\/application-receivables/);
  });
});

describe('F12 (BKG-10) the unplaced notice consumer', () => {
  it('F12: payment-unplaced.v1 is parsed leniently and handed to notifyUnplaced, with the notification retry budget', async () => {
    const calls: unknown[] = [];
    const [h, ...rest] = bookingUnplacedNoticeHandlers({
      notifyUnplaced: async (e) => {
        calls.push(e);
        return 'sent';
      },
    });
    expect(rest).toEqual([]);
    expect([h!.eventType, h!.consumer, h!.attempts]).toEqual([
      UNPLACED,
      BOOKING_UNPLACED_NOTICE_CONSUMER,
      NOTIFICATION_ATTEMPTS,
    ]);
    await h!.handle(envelope(UNPLACED, { ...unplaced, laterField: 1 }));
    expect(calls).toEqual([
      { eventId: '0196f4e0-7777-7fff-8aaa-0000000005e9', tenantId: T, propertyId: P, payload: unplaced },
    ]);
    await expect(h!.handle(envelope(UNPLACED, { ...unplaced, amountMinor: '1.5' }))).rejects.toThrow(/malformed/);
    await expect(h!.handle(envelope(UNPLACED, unplaced, null))).rejects.toThrow(/property/);
  });

  it('F12: registered with the saga only', () => {
    const deps = {
      pool: {} as never,
      kek: Buffer.alloc(32, 1),
      ids: { next: () => ID },
      clock: { now: () => new Date('2026-12-02T10:00:00Z') },
      pepper: 'worker-test-pepper-0123456789',
      nodeEnv: 'test',
      invitationSender: { send: async () => undefined } as never,
      notifications: { send: async () => ({ status: 'sent' as const, deliveryId: ID }) },
    };
    const on = buildDispatcher({ ...deps, paidBookingSaga: true } as unknown as WorkerDeps);
    expect(on.eventTypes).toContain(UNPLACED);
    const off = buildDispatcher(deps as unknown as WorkerDeps);
    expect(off.eventTypes).not.toContain(UNPLACED);
  });
});
