import { INVOICE_POSTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it } from 'vitest';
import { EventDispatcher, type EventHandler } from './dispatcher';
import { eventProcessor, type ExhaustedDelivery } from './event-processor';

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
