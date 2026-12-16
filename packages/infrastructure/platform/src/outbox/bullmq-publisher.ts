import { DOMAIN_EVENTS_QUEUE, type EventEnvelope } from '@propsquare/contracts';
import { Queue, type ConnectionOptions } from 'bullmq';
import type { EventPublisher } from './relay';

/**
 * BullMQ adapter for the EventPublisher port. `jobId = event id` makes re-relay idempotent while the
 * job is retained; completed jobs are kept 7 days so a re-relay after a Redis restart within that
 * window is deduplicated here, and consumer inboxes dedupe beyond it (ADR-0006).
 */
export interface BullMqEventPublisherOptions {
  /**
   * Attempts of the job that delivers an event of this type (m4). Defaults to 5 (ADR-0006). A consumer with its own
   * retry policy, such as the bookings notifier (BR-COM-04: 3 retries), sets it here, because all consumers of one
   * event share one job.
   */
  readonly attemptsFor?: (eventType: string) => number;
  /**
   * I7 slice 8 fix (R54): a job that waits. When the rule names one for an event, the job gets that id (BullMQ keeps one job per
   * id, so the same timed job named twice is added once) and waits `delayMs` before it runs. Null: `jobId = event id`, no delay.
   */
  readonly timedJobOf?: (event: EventEnvelope) => { readonly jobId: string; readonly delayMs: number } | null;
}

export class BullMqEventPublisher implements EventPublisher {
  readonly queue: Queue;
  private readonly attemptsFor: (eventType: string) => number;
  private readonly timedJobOf: BullMqEventPublisherOptions['timedJobOf'];

  constructor(
    connection: ConnectionOptions,
    queueName: string = DOMAIN_EVENTS_QUEUE,
    options: BullMqEventPublisherOptions = {},
  ) {
    this.attemptsFor = options.attemptsFor ?? (() => 5);
    this.timedJobOf = options.timedJobOf;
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
    await this.queue.addBulk(
      events.map((e) => {
        const timed = this.timedJobOf?.(e) ?? null;
        const opts = timed
          ? { jobId: timed.jobId, delay: Math.max(0, timed.delayMs), attempts: this.attemptsFor(e.type) }
          : { jobId: e.id, attempts: this.attemptsFor(e.type) };
        return { name: e.type, data: e, opts };
      }),
    );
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
