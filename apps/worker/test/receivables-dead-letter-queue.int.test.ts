import { RedisContainer, type StartedRedisContainer } from '@testcontainers/redis';
import { DOMAIN_EVENTS_QUEUE, INVOICE_POSTED_V1, type EventEnvelope } from '@propsquare/contracts';
import { BullMqEventPublisher, redisConnectionFromUrl, UuidV7Generator, type AlertSink } from '@propsquare/platform';
import { Queue, Worker } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventDispatcher } from '../src/dispatcher';
import { deadLetterOnExhausted, eventProcessor } from '../src/event-processor';
import { notificationAttempts } from '../src/bookings/notification-attempts';
import { InvoicePostedNotificationHandler } from '../src/receivables/notification-handler';
import { startWorkerDb, type WorkerDb } from './support/db';

/**
 * m9 (I4 slice 6, BR-COM-04, ADR-0006, NFR-13): a receivables job that always throws, run through the real BullMQ queue and
 * worker on real Redis. Its consumer exhausts its retries and is dead-lettered exactly once, with the number of attempts the
 * queue actually made, and the dead-letter alert fires. The expected attempts are the configured policy, not a literal.
 */
let db: WorkerDb;
let redis: StartedRedisContainer;
const ids = new UuidV7Generator();

const alerts: Array<{ name: string; context: Readonly<Record<string, unknown>> }> = [];
const sink: AlertSink = {
  alert(name, context) {
    alerts.push({ name, context });
  },
};

beforeAll(async () => {
  db = await startWorkerDb();
  redis = await new RedisContainer('redis:7-alpine').start();
}, 300_000);

afterAll(async () => {
  await redis?.stop();
  await db?.stop();
});

describe('BR-COM-04 receivables dead letter through the queue (m9)', () => {
  it('BR-COM-04 (@isolation): Given an invoice.posted event the notifier can never parse, When the real queue and worker run it to exhaustion, Then one dead letter records the attempts the queue made and raises the alert', async () => {
    const connection = redisConnectionFromUrl(redis.getConnectionUrl());
    const policy = notificationAttempts(INVOICE_POSTED_V1);
    // The notifier must never be reached: its handler rejects the payload before the use case runs.
    const handler = new InvoicePostedNotificationHandler({
      handleInvoicePosted: async () => {
        throw new Error('the notifier must not be reached for a malformed payload');
      },
    });
    // Counts the deliveries the queue makes: one per processor run of the job.
    let invocations = 0;
    const delivered = handler.handle.bind(handler);
    handler.handle = async (event: EventEnvelope) => {
      invocations += 1;
      return delivered(event);
    };
    const dispatcher = new EventDispatcher().register(handler);
    const publisher = new BullMqEventPublisher(connection, DOMAIN_EVENTS_QUEUE, {
      attemptsFor: (type) => dispatcher.attemptsFor(type),
    });
    const worker = new Worker(
      DOMAIN_EVENTS_QUEUE,
      eventProcessor({
        dispatcher,
        onExhausted: deadLetterOnExhausted({
          systemPool: db.systemPool,
          queue: DOMAIN_EVENTS_QUEUE,
          ids,
          alerts: sink,
        }),
      }),
      { connection, concurrency: 1 },
    );
    const event: EventEnvelope = {
      id: ids.next(),
      type: INVOICE_POSTED_V1,
      occurredAt: '2026-12-01T10:00:00.000Z',
      tenantId: ids.next(),
      propertyId: ids.next(),
      aggregateId: ids.next(),
      payload: { invoiceId: 'not-a-uuid' },
      traceparent: null,
    };
    try {
      await publisher.publish([event]);
      const queue = new Queue(DOMAIN_EVENTS_QUEUE, { connection });
      try {
        const deadline = Date.now() + 90_000;
        let rows: Array<{ attempts: number; job_id: string }> = [];
        while (Date.now() < deadline) {
          rows = (
            await db.superPool.query<{ attempts: number; job_id: string }>(
              `SELECT attempts, job_id FROM platform.dead_letter WHERE queue = $1 AND job_id LIKE $2`,
              [DOMAIN_EVENTS_QUEUE, `${event.id}%`],
            )
          ).rows;
          if (rows.length > 0) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        expect(rows).toHaveLength(1);
        const job = await queue.getJob(event.id);
        // The attempts the queue actually made (BullMQ attemptsStarted), and the configured policy for this event.
        expect(job?.opts.attempts).toBe(policy);
        expect(invocations).toBe(policy);
        expect(job?.attemptsStarted).toBe(policy);
        expect(rows[0]?.attempts).toBe(invocations);
        expect(rows[0]?.attempts).toBe(job?.attemptsStarted);
        expect(alerts.filter((a) => a.name === 'job_dead_lettered')).toHaveLength(1);
        // Report value: the configured policy for invoice.posted.v1 is the notifier's (BR-COM-04).
        process.stdout.write(`m9 dead-letter attempts (policy): ${policy}, queue made: ${job?.attemptsStarted}\n`);
      } finally {
        await queue.close();
      }
    } finally {
      await worker.close();
      await publisher.close();
    }
  }, 180_000);
});
