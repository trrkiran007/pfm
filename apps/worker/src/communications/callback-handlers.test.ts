import type { EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it, vi } from 'vitest';
import { ProviderCallbackHandler, deliveryHandlers } from './delivery-handlers';
import { CALLBACK_PURGE_JOB, WEBHOOK_UNMATCHED_CHECK_JOB, communicationsScheduledJobs } from './jobs';

/**
 * I7 slice 4 (COM-07, ADR-0018 "Webhooks", NFR-08): the worker's consumer of `communications.provider-callback.received.v1`
 * hands the stored callback to the processor under the tenant the event names (RLS); a malformed payload throws (retried and
 * dead-lettered, no silent drop). The unmatched-callback check is a platform job: it names no tenant and reads no message row.
 */
const T = '0196f3e2-0000-7aaa-8bbb-000000000001';
const P = '0196f3e2-0000-7aaa-8bbb-000000000002';
const C = '0196f3e2-0000-7aaa-8bbb-000000000003';
const M = '0196f3e2-0000-7aaa-8bbb-000000000004';
const E = '0196f3e2-0000-7aaa-8bbb-000000000005';
const TYPE = 'communications.provider-callback.received.v1';

const envelope = (payload: unknown): EventEnvelope => ({
  id: E,
  type: TYPE,
  occurredAt: '2026-12-12T04:30:00.000Z',
  tenantId: T,
  propertyId: P,
  aggregateId: C,
  payload: payload as Record<string, unknown>,
  traceparent: null,
});

describe('ADR-0018 the provider callback consumer', () => {
  it('COM-07: the callback is processed under the event tenant and property, with the event id for the inbox', async () => {
    const process = vi.fn(async () => ({ outcome: 'applied' as const, status: 'delivered' as const }));
    const h = new ProviderCallbackHandler({ process });
    expect([h.consumer, h.eventType]).toEqual(['communications.provider-callback', TYPE]);
    await h.handle(envelope({ callbackId: C, messageId: M }));
    expect(process).toHaveBeenCalledWith({ eventId: E, tenantId: T, propertyId: P, callbackId: C });
  });

  it('ADR-0006: a malformed payload throws with ids only (retried, then dead-lettered)', async () => {
    const h = new ProviderCallbackHandler({ process: vi.fn() });
    await expect(h.handle(envelope({ callbackId: 'nope' }))).rejects.toThrow(
      `malformed ${TYPE} payload for event ${E}`,
    );
  });

  it('ADR-0018: given the processor, deliveryHandlers appends the callback consumer after the slice 3 consumers', () => {
    const handlers = deliveryHandlers({
      intake: { handle: vi.fn(), planLimitReached: vi.fn() },
      dispatch: { dispatch: vi.fn() },
      callbacks: { process: vi.fn() },
    });
    expect(handlers.at(-1)?.eventType).toBe(TYPE);
    expect(handlers).toHaveLength(6);
  });
});

describe('ADR-0018 the unmatched-callback check job', () => {
  it('ADR-0018: a platform (system) job every 5 minutes, after the slice 3 jobs; it runs the check', async () => {
    const run = vi.fn(async () => ({ alerted: 0 }));
    const jobs = communicationsScheduledJobs({
      backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) },
      delivery: {
        sweepEveryMs: 60_000,
        sweep: { sweep: async () => ({ dispatched: 0 }) },
        usage: { run: async () => ({ alerted: [] }) },
      },
      callbacks: { unmatched: { run } },
    });
    const last = jobs.at(-1);
    expect(WEBHOOK_UNMATCHED_CHECK_JOB).toBe('communications.webhook-unmatched-check');
    expect([last?.name, last?.kind, last?.everyMs]).toEqual([WEBHOOK_UNMATCHED_CHECK_JOB, 'system', 300_000]);
    if (last?.kind !== 'system') throw new Error('shape');
    const now = new Date('2026-12-12T05:00:00Z');
    await last.run({ now, slot: now });
    expect(run).toHaveBeenCalledOnce();
  });

  it('ADR-0006: a failed check throws so the scheduler retries and dead-letters it', async () => {
    const jobs = communicationsScheduledJobs({
      backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) },
      callbacks: {
        unmatched: {
          run: async () => {
            throw new Error('unmatched check failed');
          },
        },
      },
    });
    const last = jobs.at(-1);
    if (last?.kind !== 'system') throw new Error('shape');
    const now = new Date('2026-12-12T05:00:00Z');
    await expect(last.run({ now, slot: now })).rejects.toThrow('unmatched check failed');
  });
});

describe('R30 / OQ-381 the callback purge job', () => {
  it('OQ-381: a platform (system) job once a day, before the unmatched check; it runs the purge', async () => {
    const run = vi.fn(async () => ({ unmatched: 0, matched: 0 }));
    const jobs = communicationsScheduledJobs({
      backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) },
      callbacks: { unmatched: { run: async () => ({ alerted: 0 }) }, purge: { run } },
    });
    expect(CALLBACK_PURGE_JOB).toBe('communications.callback-purge');
    expect(jobs.map((j) => [j.name, j.kind, j.everyMs]).slice(-2)).toEqual([
      [CALLBACK_PURGE_JOB, 'system', 24 * 3_600_000],
      [WEBHOOK_UNMATCHED_CHECK_JOB, 'system', 300_000],
    ]);
    const purge = jobs.find((j) => j.name === CALLBACK_PURGE_JOB);
    if (purge?.kind !== 'system') throw new Error('shape');
    const now = new Date('2026-12-12T05:00:00Z');
    await purge.run({ now, slot: now });
    expect(run).toHaveBeenCalledOnce();
  });

  it('ADR-0006: a failed purge throws so the scheduler retries and dead-letters it', async () => {
    const jobs = communicationsScheduledJobs({
      backfill: { run: async () => ({ alreadyDone: true, seeded: 0, pages: 0 }) },
      callbacks: {
        unmatched: { run: async () => ({ alerted: 0 }) },
        purge: {
          run: async () => {
            throw new Error('purge failed');
          },
        },
      },
    });
    const purge = jobs.find((j) => j.name === CALLBACK_PURGE_JOB);
    if (purge?.kind !== 'system') throw new Error('shape');
    const now = new Date('2026-12-12T05:00:00Z');
    await expect(purge.run({ now, slot: now })).rejects.toThrow('purge failed');
  });
});
