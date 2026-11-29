import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import {
  RECEIPT_ISSUED_V1,
  RECEIPT_REPRINT_REQUESTED_V1,
  type EventEnvelope,
  type RenderRequest,
} from '@propsquare/contracts';
import { redisConnectionFromUrl, UuidV7Generator } from '@propsquare/platform';
import { Queue, Worker } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderProcessor } from '../src/render/processor';
import { bullMqRenderAdder, renderJobOptions, RenderQueuePublisher } from '../src/render/publisher';

/**
 * I5 slice 9 fix (RCT-07, owner ruling R5; RCT-01's 60-second first render) on a real Redis with BullMQ: a burst of queued
 * receipt copies never delays a first render past it. Copies carry a lower priority, so a first render queued behind any number
 * of copies is taken next; at most one copy is in flight at a time. The renderers are stand-ins that record the order (the
 * rendering itself is proved over PostgreSQL elsewhere). Synthetic ids only.
 */
let redis: StartedRedisContainer;
const ids = new UuidV7Generator();
const TENANT = ids.next();
const PROPERTY = ids.next();

beforeAll(async () => {
  redis = await new RedisContainer('redis:7-alpine').start();
}, 300_000);
afterAll(async () => {
  await redis?.stop();
});

const envelope = (type: string, payload: Record<string, unknown>): EventEnvelope => ({
  id: ids.next(),
  type,
  occurredAt: '2026-11-27T10:00:00.000Z',
  tenantId: TENANT,
  propertyId: PROPERTY,
  aggregateId: ids.next(),
  payload,
  traceparent: null,
});
const copyEvent = () =>
  envelope(RECEIPT_REPRINT_REQUESTED_V1, { reprintId: ids.next(), receiptId: ids.next(), kind: 'print' });
const firstEvent = () => envelope(RECEIPT_ISSUED_V1, { receiptId: ids.next() });

function stand(order: string[], inFlight: { copies: number; max: number }, copyMs: number) {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    renderIssued: async () => {
      order.push('first');
      return 'rendered' as const;
    },
    renderCancelled: async () => 'rendered' as const,
    renderReprint: async () => {
      inFlight.copies += 1;
      inFlight.max = Math.max(inFlight.max, inFlight.copies);
      order.push('copy');
      await pause(copyMs);
      inFlight.copies -= 1;
      return 'rendered' as const;
    },
  };
}

async function run(
  name: string,
  concurrency: number,
  setup: (publish: (e: EventEnvelope[]) => Promise<void>) => Promise<void>,
  during?: (publish: (e: EventEnvelope[]) => Promise<void>, order: string[]) => Promise<void>,
  total = 0,
) {
  const connection = redisConnectionFromUrl(redis.getConnectionUrl());
  const queue = new Queue<RenderRequest>(name, { connection, defaultJobOptions: renderJobOptions() });
  const publisher = new RenderQueuePublisher(bullMqRenderAdder(queue));
  const publish = (e: EventEnvelope[]) => publisher.publish(e);
  const order: string[] = [];
  const inFlight = { copies: 0, max: 0 };
  await setup(publish);
  const worker = new Worker<RenderRequest>(
    name,
    renderProcessor({
      invoices: { renderPosted: async () => 'rendered', renderCancelled: async () => 'rendered' } as never,
      receipts: stand(order, inFlight, 40),
      log: () => undefined,
      busyDelayMs: 20,
    }),
    { connection, concurrency },
  );
  if (during) await during(publish, order);
  for (let i = 0; i < 400 && order.length < total; i++) await new Promise((r) => setTimeout(r, 25));
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  return { order, inFlight };
}

describe('R5 a burst of copies never delays a first render', () => {
  it('R5: ten copies queued before two first renders: with two slots the first renders are taken first, at most one copy in flight', async () => {
    const { order, inFlight } = await run(
      'render-priority-a',
      2,
      async (publish) => {
        await publish(Array.from({ length: 10 }, copyEvent));
        await publish([firstEvent(), firstEvent()]);
      },
      undefined,
      12,
    );
    expect(order).toHaveLength(12);
    expect(order.slice(0, 2)).toEqual(['first', 'first']);
    expect(order.filter((o) => o === 'copy')).toHaveLength(10);
    expect(inFlight.max).toBe(1);
  });

  it('R5: a first render queued while a burst of copies drains is taken next, after at most the copy in flight', async () => {
    const { order } = await run(
      'render-priority-b',
      1,
      async (publish) => {
        await publish(Array.from({ length: 10 }, copyEvent));
      },
      async (publish, seen) => {
        for (let i = 0; i < 200 && seen.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
        await publish([firstEvent()]);
      },
      11,
    );
    expect(order).toHaveLength(11);
    expect(order.indexOf('first')).toBeLessThanOrEqual(2);
  });
});
