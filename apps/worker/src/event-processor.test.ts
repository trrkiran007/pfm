import { INVOICE_POSTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { EventDispatcher, type EventHandler, type ExhaustedDelivery } from './dispatcher';
import { deferDelayMs, eventProcessor } from './event-processor';

/**
 * Slice 7 prep (ADR-0006, BR-COM-04): the retry budget is kept per consumer, not per event type. Two consumers of one event
 * type each keep their own attempt count; exhausting one leaves the other untouched. Synthetic ids only.
 */
const event: EventEnvelope = {
  id: '0193a1c2-7b4e-7c1d-9f00-0000000000e1',
  type: INVOICE_POSTED_V1,
  occurredAt: '2026-12-01T10:00:00.000Z',
  tenantId: '0193a1c2-7b4e-7c1d-9f00-00000000000a',
  propertyId: '0193a1c2-7b4e-7c1d-9f00-0000000000b1',
  aggregateId: '0193a1c2-7b4e-7c1d-9f00-0000000000c1',
  payload: {},
  traceparent: null,
};

interface FakeConsumer extends EventHandler {
  calls: number;
}

/** A consumer with its own budget; `fails` decides, per call of this consumer, whether it throws. */
function consumer(name: string, budget: number | undefined, fails: (call: number) => boolean): FakeConsumer {
  const h: FakeConsumer = {
    consumer: name,
    eventType: INVOICE_POSTED_V1,
    attempts: budget,
    calls: 0,
    async handle() {
      h.calls += 1;
      if (fails(h.calls)) throw new Error(`${name} failed on call ${h.calls}`);
    },
  };
  return h;
}

/** One queue attempt of the job: the processor runs with the attempt number the queue started (BullMQ attemptsStarted). */
const attempt = (n: number) => ({ data: event, attemptsStarted: n });

describe('BR-COM-04 retry budget per consumer (slice 7 prep)', () => {
  it('BR-COM-04: Given a notifier with 4 attempts and a renderer with 5, both always failing, When the queue makes 5 attempts, Then each is exhausted on its own attempt count and the job is retried until then', async () => {
    const notifier = consumer('test.notifier', 4, () => true);
    const renderer = consumer('test.pdf-renderer', 5, () => true);
    const dispatcher = new EventDispatcher().register(notifier).register(renderer);
    const exhausted: ExhaustedDelivery[] = [];
    const process = eventProcessor({
      dispatcher,
      onExhausted: async (d) => {
        exhausted.push(d);
      },
    });

    for (const n of [1, 2, 3]) await expect(process(attempt(n))).rejects.toThrow(/retried for/);
    // Attempt 4: the notifier exhausts its budget, the renderer still has one attempt left, so the job is retried.
    await expect(process(attempt(4))).rejects.toThrow(/test.pdf-renderer/);
    // Attempt 5: the notifier is never called again; the renderer exhausts and the job completes.
    await expect(process(attempt(5))).resolves.toBeUndefined();

    expect(exhausted.map((d) => [d.consumer, d.attempts])).toEqual([
      ['test.notifier', 4],
      ['test.pdf-renderer', 5],
    ]);
    expect(notifier.calls).toBe(4);
    expect(renderer.calls).toBe(5);
  });

  it('BR-COM-04: Given a consumer with 2 attempts that always fails and one that succeeds, When the second attempt runs, Then the failing one is exhausted and the other is not dead-lettered', async () => {
    const failing = consumer('test.failing', 2, () => true);
    const healthy = consumer('test.healthy', 5, () => false);
    const dispatcher = new EventDispatcher().register(failing).register(healthy);
    const exhausted: ExhaustedDelivery[] = [];
    const process = eventProcessor({
      dispatcher,
      onExhausted: async (d) => {
        exhausted.push(d);
      },
    });

    await expect(process(attempt(1))).rejects.toThrow(/retried for test.failing/);
    await expect(process(attempt(2))).resolves.toBeUndefined();

    expect(exhausted).toEqual([expect.objectContaining({ consumer: 'test.failing', attempts: 2 })]);
    expect(healthy.calls).toBe(2);
  });

  it('BR-COM-04: Given every consumer succeeds, When the event is processed, Then nothing is exhausted and the job completes', async () => {
    const ok = consumer('test.ok', 4, () => false);
    const process = eventProcessor({
      dispatcher: new EventDispatcher().register(ok),
      onExhausted: async () => {
        throw new Error('nothing may be exhausted');
      },
    });
    await expect(process(attempt(1))).resolves.toBeUndefined();
    expect(ok.calls).toBe(1);
  });

  it('BR-COM-04: Given consumers of one event type with budgets 4 and 5, When the job is enqueued, Then the job gets the largest budget of its consumers', () => {
    const dispatcher = new EventDispatcher()
      .register(consumer('test.notifier', 4, () => false))
      .register(consumer('test.pdf-renderer', 5, () => false));
    expect(dispatcher.attemptsFor(INVOICE_POSTED_V1)).toBe(5);
    expect(dispatcher.attemptsFor('property-registry.unit.created.v1')).toBe(5);
  });
});

describe('R25 M4 a deferred event waits without spending an attempt', () => {
  const deferring = (calls: number[]): EventHandler => ({
    consumer: 'communications.intake',
    eventType: INVOICE_POSTED_V1,
    attempts: 2,
    async handle() {
      calls.push(1);
      throw Object.assign(new Error('preferences_backfill_pending'), { deferred: true });
    },
  });

  it('R25 M4: a deferral asks the job to wait (1 s, doubled per deferral, at most 60 s) and is not dead-lettered', async () => {
    const calls: number[] = [];
    const exhausted: ExhaustedDelivery[] = [];
    const run = eventProcessor({
      dispatcher: new EventDispatcher().register(deferring(calls)),
      onExhausted: async (x) => void exhausted.push(x),
    });
    const waits: number[] = [];
    // attemptsStarted counts every start; the deferrals already made are not attempts of the consumer's budget.
    for (const [attemptsStarted, deferrals] of [
      [1, 0],
      [5, 4],
      [40, 39],
    ] as const) {
      await expect(
        run({ data: event, attemptsStarted, deferrals, defer: async (ms) => void waits.push(ms) }),
      ).rejects.toMatchObject({ deferred: true });
    }
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([1_000, 16_000, 60_000]);
    expect(exhausted).toEqual([]);
    expect([0, 1, 5, 6, 39].map(deferDelayMs)).toEqual([1_000, 2_000, 32_000, 60_000, 60_000]);
  });

  it('R25 M4: after deferrals, a real failure counts from the attempts that were not deferrals', async () => {
    let defer = true;
    const exhausted: ExhaustedDelivery[] = [];
    const h: EventHandler = {
      consumer: 'communications.intake',
      eventType: INVOICE_POSTED_V1,
      attempts: 2,
      async handle() {
        if (defer) throw Object.assign(new Error('pending'), { deferred: true });
        throw new Error('boom');
      },
    };
    const run = eventProcessor({
      dispatcher: new EventDispatcher().register(h),
      onExhausted: async (x) => void exhausted.push(x),
    });
    await expect(
      run({ data: event, attemptsStarted: 7, deferrals: 6, defer: async () => undefined }),
    ).rejects.toMatchObject({
      deferred: true,
    });
    defer = false;
    // Seventh deferral done: attempt 8 of the queue is the consumer's 1st real attempt (retried), attempt 9 its 2nd (exhausted).
    await expect(run({ data: event, attemptsStarted: 8, deferrals: 7 })).rejects.toThrow(/retried/);
    expect(exhausted).toEqual([]);
    await run({ data: event, attemptsStarted: 9, deferrals: 7 });
    expect(exhausted.map((x) => [x.consumer, x.attempts])).toEqual([['communications.intake', 2]]);
  });
});
