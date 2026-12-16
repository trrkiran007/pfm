import { BOOKING_REFUND_NOTICE_CONSUMER } from '@propsquare/application-bookings';
import { BOOKING_REFUND_CONSUMER } from '@propsquare/application-receivables';
import type { EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { bookingsScheduledJobs, PENDING_START_SWEEP_JOB, STALE_HOLD_SWEEP_JOB } from '../composition/bookings-jobs';
import { buildDispatcher, type WorkerDeps } from '../composition/build';
import { bookingRefundHandlers } from '../receivables/booking-refund-handlers';
import { DEFAULT_EVENT_ATTEMPTS, NOTIFICATION_ATTEMPTS } from './notification-attempts';
import { bookingRefundNoticeHandlers } from './payment-saga-handlers';

/**
 * I6 slice 5 worker (BR-BKG-05, OQ-210, OQ-222, BKG-10, ADR-0006, OQ-128). Receivables consumes `bookings.booking.refund-due.v1`
 * (its presentation lives in apps/worker/src/receivables), Bookings consumes `receivables.booking-refund.credited.v1` for the
 * member's "refund credited" notice (the notification retry budget); both parse leniently and refuse a malformed payload or one
 * without a property; both are registered with the paid booking saga only. The pending-at-start sweep is a tenant job beside the
 * stale-hold sweep, on its interval. Synthetic ids.
 */
const T = '0196f4e0-7777-7fff-8aaa-0000000006a1';
const P = '0196f4e0-7777-7fff-8aaa-0000000006a2';
const ID = '0196f4e0-7777-7fff-8aaa-0000000006a3';
const REFUND_DUE = 'bookings.booking.refund-due.v1';
const CREDITED = 'receivables.booking-refund.credited.v1';
const envelope = (type: string, payload: unknown, propertyId: string | null = P): EventEnvelope =>
  ({
    id: '0196f4e0-7777-7fff-8aaa-0000000006e9',
    type,
    occurredAt: '2026-12-02T10:00:00.000Z',
    tenantId: T,
    propertyId,
    aggregateId: ID,
    payload,
  }) as EventEnvelope;
const refundDue = {
  bookingId: ID,
  amenityId: ID,
  memberId: ID,
  unitId: null,
  accountId: ID,
  status: 'cancelled',
  initiator: 'consumer',
  feeMinor: '75000',
  taxMinor: '13500',
  depositMinor: '500000',
  refundMinor: '588500',
};
const credited = {
  bookingId: ID,
  accountId: ID,
  invoiceId: ID,
  creditId: ID,
  origin: 'booking_refund',
  requestedMinor: '588500',
  creditedMinor: '588500',
  appliedMinor: '0',
  creditedOn: '2026-12-02',
};

describe('OQ-210 Receivables consumes refund-due.v1', () => {
  it('OQ-210 / OQ-128: one handler, parsed leniently and handed to BookingRefunds; malformed or propertyless payloads throw', async () => {
    const calls: unknown[] = [];
    const [h, ...rest] = bookingRefundHandlers({
      handle: async (e) => {
        calls.push(e);
        return 'credited';
      },
    });
    expect(rest).toEqual([]);
    expect([h!.eventType, h!.consumer, h!.attempts]).toEqual([
      REFUND_DUE,
      BOOKING_REFUND_CONSUMER,
      DEFAULT_EVENT_ATTEMPTS,
    ]);
    await h!.handle(envelope(REFUND_DUE, { ...refundDue, laterField: 1 }));
    expect(calls).toEqual([
      { eventId: '0196f4e0-7777-7fff-8aaa-0000000006e9', tenantId: T, propertyId: P, payload: refundDue },
    ]);
    await expect(h!.handle(envelope(REFUND_DUE, { ...refundDue, refundMinor: '1' }))).rejects.toThrow(/malformed/);
    await expect(h!.handle(envelope(REFUND_DUE, refundDue, null))).rejects.toThrow(/property/);
  });
});

describe('BKG-10 the refund credited notice', () => {
  it('BKG-10: credited.v1 is parsed leniently and handed to notifyRefundCredited, with the notification retry budget', async () => {
    const calls: unknown[] = [];
    const [h, ...rest] = bookingRefundNoticeHandlers({
      notifyRefundCredited: async (e) => {
        calls.push(e);
        return 'sent';
      },
    });
    expect(rest).toEqual([]);
    expect([h!.eventType, h!.consumer, h!.attempts]).toEqual([
      CREDITED,
      BOOKING_REFUND_NOTICE_CONSUMER,
      NOTIFICATION_ATTEMPTS,
    ]);
    await h!.handle(envelope(CREDITED, { ...credited, laterField: true }));
    expect(calls).toEqual([
      { eventId: '0196f4e0-7777-7fff-8aaa-0000000006e9', tenantId: T, propertyId: P, payload: credited },
    ]);
    await expect(h!.handle(envelope(CREDITED, { ...credited, appliedMinor: '588501' }))).rejects.toThrow(/malformed/);
    await expect(h!.handle(envelope(CREDITED, credited, null))).rejects.toThrow(/property/);
  });

  it('ADR-0006: both consumers are registered with the paid booking saga only', () => {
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
    expect(on.eventTypes).toEqual(expect.arrayContaining([REFUND_DUE, CREDITED]));
    const off = buildDispatcher(deps as unknown as WorkerDeps);
    expect(off.eventTypes).not.toContain(REFUND_DUE);
    expect(off.eventTypes).not.toContain(CREDITED);
  });
});

describe('OQ-222 the pending-at-start sweep job', () => {
  it('OQ-222: a tenant job beside the stale-hold sweep, on the same interval', () => {
    const jobs = bookingsScheduledJobs({
      kek: Buffer.alloc(32, 1),
      reminderEveryMs: 60_000,
      holdSweepEveryMs: 30_000,
      batchSize: 10,
      idempotencyRetentionMs: 3_600_000,
      idempotencyPurgeEveryMs: 3_600_000,
    });
    const sweep = jobs.find((j) => j.name === PENDING_START_SWEEP_JOB);
    expect(PENDING_START_SWEEP_JOB).toBe('bookings.pending-start-sweep');
    expect(sweep).toMatchObject({ kind: 'tenant', everyMs: 30_000 });
    expect(jobs.map((j) => j.name)).toContain(STALE_HOLD_SWEEP_JOB);
  });
});
