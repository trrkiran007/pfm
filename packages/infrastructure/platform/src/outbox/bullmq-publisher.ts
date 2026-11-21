import { DOMAIN_EVENTS_QUEUE, type EventEnvelope } from '@propsquare/contracts';
import { Queue, type ConnectionOptions } from 'bullmq';
import type { EventPublisher } from './relay';

/**
 * BullMQ adapter for the EventPublisher port. `jobId = event id` makes re-relay idempotent while the
 * job is retained; completed jobs are kept 7 days so a re-relay after a Redis restart within that
 * window is deduplicated here, and consumer inboxes dedupe beyond it (ADR-0006).
 */
export class BullMqEventPublisher implements EventPublisher {
  readonly queue: Queue;

  constructor(connection: ConnectionOptions, queueName: string = DOMAIN_EVENTS_QUEUE) {
    this.queue = new Queue(queueName, {
      connection,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 1_000 },
        removeOnComplete: { age: 7 * 24 * 3600 },
        removeOnFail: false,
      },
    });
  }

  async publish(events: readonly EventEnvelope[]): Promise<void> {
    if (events.length === 0) return;
    await this.queue.addBulk(events.map((e) => ({ name: e.type, data: e, opts: { jobId: e.id } })));
  }

  close(): Promise<void> {
    return this.queue.close();
  }
}

/** Parse a redis:// URL into BullMQ connection options (maxRetriesPerRequest must be null for workers). */
export function redisConnectionFromUrl(url: string): ConnectionOptions {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname && u.pathname !== '/' ? Number(u.pathname.slice(1)) : undefined,
    tls: u.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}
