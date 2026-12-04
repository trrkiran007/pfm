import {
  BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER,
  BOOKING_DEPOSIT_NOTICE_CONSUMER,
} from '@propsquare/application-bookings';
import { DEPOSIT_RELEASE_CONSUMER } from '@propsquare/application-receivables';
import type { EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { bookingsScheduledJobs, DEPOSIT_RELEASE_SWEEP_JOB, STALE_HOLD_SWEEP_JOB } from '../composition/bookings-jobs';
import { buildDispatcher, type WorkerDeps } from '../composition/build';
import { depositReleaseHandlers } from '../receivables/deposit-release-handlers';
import { DEFAULT_EVENT_ATTEMPTS, NOTIFICATION_ATTEMPTS } from './notification-attempts';
import { bookingDepositNoticeHandlers } from './payment-saga-handlers';

/**
 * I6 slice 8 worker (BKG-12, BKG-10, OQ-220, ADR-0006, OQ-128). Receivables consumes `bookings.deposit.released.v1` (its
 * presentation lives in apps/worker/src/receivables); Bookings tells the member: "deposit released" from
 * `receivables.booking-refund.credited.v1` and "deposit forfeited" from `bookings.deposit.released.v1` (the notification retry
 * budget). All parse leniently and refuse a malformed payload or one without a property; all are registered with the paid booking
 * saga only. The flag-off deposit sweep is a tenant job beside the stale-hold sweep, on its interval, with the flag reader.
 * Synthetic ids.
 */
const T = '0196f4e0-7777-7fff-8aaa-0000000008a1';
const P = '0196f4e0-7777-7fff-8aaa-0000000008a2';
const ID = '0196f4e0-7777-7fff-8aaa-0000000008a3';
const EVENT = '0196f4e0-7777-7fff-8aaa-0000000008e9';
const RELEASED = 'bookings.deposit.released.v1';
const CREDITED = 'receivables.booking-refund.credited.v1';
const envelope = (type: string, payload: unknown, propertyId: string | null = P): EventEnvelope =>
  ({
    id: EVENT,
    type,
    occurredAt: '2026-12-08T10:00:00.000Z',
    tenantId: T,
    propertyId,
    aggregateId: ID,
    payload,
  }) as EventEnvelope;
const released = {
  bookingId: ID,
  depositId: ID,
  amenityId: ID,
  memberId: ID,
  accountId: ID,
  state: 'partially_released',
  heldMinor: '500000',
  releasedMinor: '350000',
  deductedMinor: '150000',
  decidedBy: 'staff',
  version: 1,
};
const credited = {
  bookingId: ID,
  accountId: ID,
  invoiceId: ID,
  creditId: ID,
  origin: 'deposit_release',
  requestedMinor: '350000',
  creditedMinor: '350000',
  appliedMinor: '0',
  creditedOn: '2026-12-08',
};

describe('BKG-12 Receivables consumes deposit.released.v1', () => {
  it('BKG-12 / OQ-128: one handler, parsed leniently and handed to DepositReleases; malformed or propertyless payloads throw', async () => {
    const calls: unknown[] = [];
    const [h, ...rest] = depositReleaseHandlers({
      handle: async (e) => {
        calls.push(e);
        return 'credited';
      },
    });
    expect(rest).toEqual([]);
    expect([h!.eventType, h!.consumer, h!.attempts]).toEqual([
      RELEASED,
      DEPOSIT_RELEASE_CONSUMER,
      DEFAULT_EVENT_ATTEMPTS,
    ]);
    await h!.handle(envelope(RELEASED, { ...released, laterField: 1 }));
    expect(calls).toEqual([{ eventId: EVENT, tenantId: T, propertyId: P, payload: released }]);
    await expect(h!.handle(envelope(RELEASED, { ...released, deductedMinor: '1' }))).rejects.toThrow(/malformed/);
    await expect(h!.handle(envelope(RELEASED, released, null))).rejects.toThrow(/property/);
  });
});

describe('BKG-10 the deposit notices', () => {
  it('BKG-10: credited.v1 goes to notifyDepositReleased and deposit.released.v1 to notifyDepositForfeited, with the notification retry budget', async () => {
    const calls: [string, unknown][] = [];
    const handlers = bookingDepositNoticeHandlers({
      notifyDepositReleased: async (e) => {
        calls.push(['released', e]);
        return 'sent';
      },
      notifyDepositForfeited: async (e) => {
        calls.push(['forfeited', e]);
        return 'skipped';
      },
    });
    expect(handlers.map((h) => [h.eventType, h.consumer, h.attempts])).toEqual([
      [CREDITED, BOOKING_DEPOSIT_NOTICE_CONSUMER, NOTIFICATION_ATTEMPTS],
      [RELEASED, BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER, NOTIFICATION_ATTEMPTS],
    ]);
    await handlers[0]!.handle(envelope(CREDITED, { ...credited, laterField: true }));
    await handlers[1]!.handle(envelope(RELEASED, released));
    expect(calls).toEqual([
      ['released', { eventId: EVENT, tenantId: T, propertyId: P, payload: credited }],
      ['forfeited', { eventId: EVENT, tenantId: T, propertyId: P, payload: released }],
    ]);
    await expect(handlers[0]!.handle(envelope(CREDITED, { ...credited, origin: 'gift' }))).rejects.toThrow(/malformed/);
    await expect(handlers[1]!.handle(envelope(RELEASED, released, null))).rejects.toThrow(/property/);
  });

  it('ADR-0006: the deposit consumers are registered with the paid booking saga only', () => {
    const deps = {
      pool: {} as never,
      kek: Buffer.alloc(32, 1),
      ids: { next: () => ID },
      clock: { now: () => new Date('2026-12-08T10:00:00Z') },
      pepper: 'worker-test-pepper-0123456789',
      invitationSender: { send: async () => undefined } as never,
      notifications: { send: async () => ({ status: 'sent' as const, deliveryId: ID }) },
    };
    const on = buildDispatcher({ ...deps, paidBookingSaga: true } as unknown as WorkerDeps);
    expect(on.eventTypes).toEqual(expect.arrayContaining([RELEASED, CREDITED]));
    const off = buildDispatcher(deps as unknown as WorkerDeps);
    expect(off.eventTypes).not.toContain(RELEASED);
  });

  it('ADR-0006 (ct M1 / WK5, WK7): the paid booking saga registers the three deposit consumers by name, on their events', () => {
    const deps = {
      pool: {} as never,
      kek: Buffer.alloc(32, 1),
      ids: { next: () => ID },
      clock: { now: () => new Date('2026-12-08T10:00:00Z') },
      pepper: 'worker-test-pepper-0123456789',
      invitationSender: { send: async () => undefined } as never,
      notifications: { send: async () => ({ status: 'sent' as const, deliveryId: ID }) },
    };
    const on = buildDispatcher({ ...deps, paidBookingSaga: true } as unknown as WorkerDeps);
    expect(on.consumersOf(RELEASED)).toEqual(
      expect.arrayContaining([DEPOSIT_RELEASE_CONSUMER, BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER]),
    );
    expect(on.consumersOf(CREDITED)).toContain(BOOKING_DEPOSIT_NOTICE_CONSUMER);
    expect([
      DEPOSIT_RELEASE_CONSUMER,
      BOOKING_DEPOSIT_NOTICE_CONSUMER,
      BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER,
    ]).toEqual([
      'receivables.deposit-release',
      'bookings.deposit-released-notice',
      'bookings.deposit-forfeited-notice',
    ]);
    const off = buildDispatcher(deps as unknown as WorkerDeps);
    expect(off.consumersOf(RELEASED)).toEqual([]);
    expect(off.consumersOf(CREDITED)).not.toContain(BOOKING_DEPOSIT_NOTICE_CONSUMER);
  });
});

describe('OQ-220 the flag-off deposit sweep job', () => {
  it('OQ-220: a tenant job beside the stale-hold sweep, on the same interval, reading the flag through the configured reader', async () => {
    const asked: [string, string][] = [];
    const jobs = bookingsScheduledJobs({
      kek: Buffer.alloc(32, 1),
      reminderEveryMs: 60_000,
      holdSweepEveryMs: 30_000,
      batchSize: 10,
      idempotencyRetentionMs: 3_600_000,
      idempotencyPurgeEveryMs: 3_600_000,
      flags: {
        isEnabled: async (t, key) => {
          asked.push([t, key]);
          return true;
        },
      },
    });
    const sweep = jobs.find((j) => j.name === DEPOSIT_RELEASE_SWEEP_JOB);
    expect(DEPOSIT_RELEASE_SWEEP_JOB).toBe('bookings.deposit-release-sweep');
    expect(sweep).toMatchObject({ kind: 'tenant', everyMs: 30_000 });
    expect(jobs.map((j) => j.name)).toContain(STALE_HOLD_SWEEP_JOB);
    // Flag on: the job asks the flag and claims nothing (no query on the transaction).
    const more = await (sweep as { run: (a: unknown) => Promise<boolean> }).run({
      tenantId: T,
      tx: { client: { query: async () => ({ rows: [] }) } },
      now: new Date('2026-12-08T10:00:00Z'),
    });
    expect(more).toBe(false);
    expect(asked).toEqual([[T, 'bkg.deposit_release']]);
  });
});
