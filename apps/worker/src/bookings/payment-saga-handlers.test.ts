import { BOOKING_PAYMENT_CONSUMER, BOOKING_REVERSAL_CONSUMER } from '@propsquare/application-bookings';
import { BOOKING_SETTLEMENT_CONSUMER } from '@propsquare/application-receivables';
import { PAYMENT_REVERSED_V1, PAYMENT_SUCCEEDED_V1, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { buildDispatcher, type WorkerDeps } from '../composition/build';
import { DEFAULT_EVENT_ATTEMPTS } from './notification-attempts';
// F8 (A7): the settlement handlers moved to the receivables presentation.
import { bookingSettlementHandlers, PAID_BOOKING_SETTLEMENT_EVENTS } from '../receivables/booking-settlement-handlers';
import { bookingPaymentHandlers } from './payment-saga-handlers';

/**
 * I6 slice 4, worker (ADR-0006 steps 4 to 6; OQ-128, OQ-216, OQ-217): the paid booking saga's consumers. Bookings consumes
 * `receivables.payment.succeeded.v1` and `receivables.payment.reversed.v1`; Receivables consumes the Bookings decisions
 * (confirmed, approved, payment-unplaced, rejected, cancelled, expired). Each payload is parsed leniently with its contract
 * schema (OQ-128: unknown keys ignored, known fields checked) before the use case sees it; a malformed payload or an event without
 * a property throws, so the queue retries and then dead-letters it with an alert. Default retry budget (ADR-0006). Synthetic ids.
 */
const T = '0196f4e0-7777-7fff-8aaa-0000000004a1';
const P = '0196f4e0-7777-7fff-8aaa-0000000004a2';
const ID = '0196f4e0-7777-7fff-8aaa-0000000004a3';
const envelope = (type: string, payload: unknown, propertyId: string | null = P): EventEnvelope =>
  ({
    id: '0196f4e0-7777-7fff-8aaa-0000000004e9',
    type,
    occurredAt: '2026-12-01T10:00:00.000Z',
    tenantId: T,
    propertyId,
    aggregateId: ID,
    payload,
  }) as EventEnvelope;

const succeeded = {
  paymentId: ID,
  accountId: ID,
  collectingEntityId: ID,
  channel: 'online',
  mode: 'online',
  paymentDate: '2026-12-01',
  amountMinor: '677000',
  allocatedMinor: '0',
  advanceMinor: '677000',
  allocations: [],
  receiptId: ID,
  realisation: 'final',
  postedOn: '2026-12-01',
  purpose: 'booking',
  bookingId: ID,
  laterField: 1,
};

describe('ADR-0006 step 4 the Bookings handlers of the payment events', () => {
  it('ADR-0006: payment.succeeded and payment.reversed are consumed by their bookings consumers with the default budget', () => {
    const handlers = bookingPaymentHandlers({
      paymentSucceeded: async () => 'confirmed',
      paymentReversed: async () => 'ignored',
    });
    expect(handlers.map((h) => [h.eventType, h.consumer, h.attempts])).toEqual([
      [PAYMENT_SUCCEEDED_V1, BOOKING_PAYMENT_CONSUMER, DEFAULT_EVENT_ATTEMPTS],
      [PAYMENT_REVERSED_V1, BOOKING_REVERSAL_CONSUMER, DEFAULT_EVENT_ATTEMPTS],
    ]);
  });

  it('OQ-128 / OQ-216: a payment payload is parsed leniently (an unknown key ignored) and handed over with the envelope ids', async () => {
    const calls: unknown[] = [];
    const [h] = bookingPaymentHandlers({
      paymentSucceeded: async (e) => {
        calls.push(e);
        return 'confirmed';
      },
      paymentReversed: async () => 'ignored',
    });
    await h!.handle(envelope(PAYMENT_SUCCEEDED_V1, succeeded));
    expect(calls).toEqual([
      {
        eventId: '0196f4e0-7777-7fff-8aaa-0000000004e9',
        tenantId: T,
        propertyId: P,
        payload: expect.objectContaining({ paymentId: ID, bookingId: ID, purpose: 'booking', realisation: 'final' }),
      },
    ]);
    expect((calls[0] as { payload: Record<string, unknown> }).payload).not.toHaveProperty('laterField');
  });

  it('ADR-0006: a malformed payment payload or an event without a property throws (retried, then dead-lettered)', async () => {
    const [h] = bookingPaymentHandlers({
      paymentSucceeded: async () => 'confirmed',
      paymentReversed: async () => 'ignored',
    });
    await expect(h!.handle(envelope(PAYMENT_SUCCEEDED_V1, { ...succeeded, amountMinor: 'x' }))).rejects.toThrow(
      /malformed/,
    );
    await expect(h!.handle(envelope(PAYMENT_SUCCEEDED_V1, succeeded, null))).rejects.toThrow(/property/);
  });
});

describe('ADR-0006 step 5 the Receivables handlers of the Bookings decisions', () => {
  it('ADR-0006: one settlement handler per decision type, all as receivables.booking-settlement', () => {
    const handlers = bookingSettlementHandlers({ handle: async () => 'ignored' });
    expect(handlers.map((h) => h.eventType)).toEqual([...PAID_BOOKING_SETTLEMENT_EVENTS]);
    expect(PAID_BOOKING_SETTLEMENT_EVENTS).toEqual([
      'bookings.booking.confirmed.v1',
      'bookings.booking.approved.v1',
      'bookings.booking.payment-unplaced.v1',
      'bookings.booking.rejected.v1',
      'bookings.booking.cancelled.v1',
      'bookings.booking.expired.v1',
    ]);
    expect(new Set(handlers.map((h) => h.consumer))).toEqual(new Set([BOOKING_SETTLEMENT_CONSUMER]));
  });

  it('AMN-04: a confirmed payload with its charge facts reaches the settlement with its type and ids', async () => {
    const calls: { eventType: string; payload: Record<string, unknown> }[] = [];
    const [h] = bookingSettlementHandlers({
      handle: async (e) => {
        calls.push(e);
        return 'invoiced';
      },
    });
    const payload = {
      bookingId: ID,
      amenityId: ID,
      memberId: ID,
      unitId: null,
      startsAt: '2026-12-05T12:30:00.000Z',
      endsAt: '2026-12-05T16:30:00.000Z',
      headCount: 1,
      status: 'confirmed',
      createdByKind: 'consumer',
      accountId: ID,
      paymentOption: 'online',
      chargeHeadId: ID,
      taxRateBp: 1800,
      feeMinor: '150000',
      taxMinor: '27000',
      roundOffMinor: '0',
      depositMinor: '500000',
    };
    await h!.handle(envelope('bookings.booking.confirmed.v1', payload));
    expect(calls).toEqual([
      expect.objectContaining({ eventType: 'bookings.booking.confirmed.v1', payload, tenantId: T }),
    ]);
    await expect(h!.handle(envelope('bookings.booking.confirmed.v1', { ...payload, feeMinor: '1.5' }))).rejects.toThrow(
      /malformed/,
    );
  });
});

describe('ADR-0006 the worker registers the saga consumers in production (paidBookingSaga)', () => {
  const deps = {
    pool: {} as never,
    kek: Buffer.alloc(32, 1),
    ids: { next: () => ID },
    clock: { now: () => new Date('2026-12-01T10:00:00Z') },
    pepper: 'worker-test-pepper-0123456789',
    nodeEnv: 'test',
    invitationSender: { send: async () => undefined } as never,
    notifications: { send: async () => ({ status: 'sent' as const, deliveryId: ID }) },
  };

  it('ADR-0006: with the saga on, the payment and decision events are routed and both source schemas are drained', () => {
    const d = buildDispatcher({ ...deps, paidBookingSaga: true } as unknown as WorkerDeps);
    for (const t of [PAYMENT_SUCCEEDED_V1, PAYMENT_REVERSED_V1, ...PAID_BOOKING_SETTLEMENT_EVENTS])
      expect(d.eventTypes, t).toContain(t);
    expect(d.sourceSchemas).toEqual(expect.arrayContaining(['bookings', 'receivables']));
  });

  it('ADR-0006: a composition without the saga (the I3 to I5 worker tests) registers none of its consumers', () => {
    const d = buildDispatcher(deps as unknown as WorkerDeps);
    expect(d.eventTypes).not.toContain(PAYMENT_REVERSED_V1);
    expect(d.eventTypes).not.toContain('bookings.booking.payment-unplaced.v1');
  });
});
