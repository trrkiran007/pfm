import { GATEWAY_EVENT_RECEIVED_V1, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { DEFAULT_EVENT_ATTEMPTS } from '../bookings/notification-attempts';
import { GatewayEventReceivedHandler } from './gateway-event.handler';
import { ONLINE_ORDER_SWEEP_JOB, onlinePaymentJobs } from './online-jobs';

/**
 * I5 slice 4 fix pass, worker (OQ-141, OQ-143, NFR-13; ADR-0006, ADR-0016 as reworked): the backstop consumer of
 * receivables.gateway-event.received.v1 applies the stored event through the system entry (the same application as the
 * webhook's inline fast path, one inbox row per event); a malformed payload, an event without a property or a transient
 * refusal throws, so the queue retries it with backoff and dead-letters it with an alert. The sweep of online orders past their
 * window is a tenant job with no transaction of its own. Synthetic ids only.
 */
const T = '0196f4e0-7777-7fff-8aaa-0000000000a1';
const P = '0196f4e0-7777-7fff-8aaa-0000000000a2';
const ROW = '0196f4e0-7777-7fff-8aaa-0000000000a3';
const C = '0196f4e0-7777-7fff-8aaa-0000000000a4';
const envelope = (payload: unknown, propertyId: string | null = P): EventEnvelope =>
  ({
    id: '0196f4e0-7777-7fff-8aaa-0000000000e9',
    type: GATEWAY_EVENT_RECEIVED_V1,
    occurredAt: '2026-11-27T10:00:00.000Z',
    tenantId: T,
    propertyId,
    aggregateId: ROW,
    payload,
  }) as EventEnvelope;

describe('OQ-143 the backstop consumer of receivables.gateway-event.received.v1', () => {
  it('OQ-143 / ADR-0006: it consumes the stored-event type as receivables.gateway-webhook with the default retry budget', () => {
    const h = new GatewayEventReceivedHandler({ applyStoredEvent: async () => 'applied' });
    expect([h.eventType, h.consumer, h.attempts]).toEqual([
      GATEWAY_EVENT_RECEIVED_V1,
      'receivables.gateway-webhook',
      DEFAULT_EVENT_ATTEMPTS,
    ]);
  });

  it('OQ-143: the stored event is applied in its tenant and property with a request id naming the outbox event', async () => {
    const calls: unknown[][] = [];
    const h = new GatewayEventReceivedHandler({
      applyStoredEvent: async (...args) => (calls.push(args), 'duplicate'),
    });
    await h.handle(envelope({ gatewayEventRowId: ROW, credentialId: C }));
    expect(calls).toEqual([[T, P, ROW, 'backstop:0196f4e0-7777-7fff-8aaa-0000000000e9']]);
  });

  it('ADR-0006 / NFR-13: a malformed payload, a missing property or a transient refusal throws (retried, then dead-lettered)', async () => {
    const h = new GatewayEventReceivedHandler({ applyStoredEvent: async () => 'applied' });
    await expect(h.handle(envelope({ gatewayEventRowId: 'x', credentialId: C }))).rejects.toThrow(/malformed/);
    await expect(h.handle(envelope({ gatewayEventRowId: ROW, credentialId: C, extra: 1 }))).rejects.toThrow(
      /malformed/,
    );
    await expect(h.handle(envelope({ gatewayEventRowId: ROW, credentialId: C }, null))).rejects.toThrow(/property/);
    const busy = new GatewayEventReceivedHandler({
      applyStoredEvent: async () => {
        throw new Error('lock timeout');
      },
    });
    await expect(busy.handle(envelope({ gatewayEventRowId: ROW, credentialId: C }))).rejects.toThrow(/lock timeout/);
  });
});

describe('OQ-141 the sweep of online orders past their window', () => {
  it('OQ-141: one tenant job with no transaction of its own, every interval, calling the sweep with the slot as request id', async () => {
    const calls: string[][] = [];
    const jobs = onlinePaymentJobs(
      { sweepEveryMs: 300_000 },
      {
        sweepTenant: async (t, r) => (
          calls.push([t, r]),
          { captured: 0, failed: 0, waiting: 0, unavailable: 0, unprocessedEvents: 0 }
        ),
      },
    );
    expect(jobs.map((j) => [j.kind, j.transaction, j.name, j.everyMs])).toEqual([
      ['tenant', 'none', ONLINE_ORDER_SWEEP_JOB, 300_000],
    ]);
    expect(ONLINE_ORDER_SWEEP_JOB).toBe('receivables.online-order-sweep');
    const slot = new Date('2026-11-27T10:05:00.000Z');
    await jobs[0]!.run({ tenantId: T, slot, now: slot } as never);
    expect(calls).toEqual([[T, 'online-sweep:2026-11-27T10:05:00.000Z']]);
  });
});
