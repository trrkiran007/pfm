// I5 slice 0 (BIL-07, BIL-13, ADR-0006): the render queue is fed by the outbox relay. The relay publishes each outbox batch to
// every publisher in turn; the render publisher adds one render job per render-triggering event, keyed by the event id, so a
// re-relay adds nothing new (BullMQ dedupes on jobId) and the render request leaves with the same outbox row as the event.
import { renderRequestFor, RENDER_PRIORITY, RENDER_QUEUE, type RenderRequest } from '@propsquare/contracts';
import type { EventPublisher } from '@propsquare/platform';
import type { EventEnvelope } from '@propsquare/contracts';
import type { JobsOptions, Queue } from 'bullmq';

export { RENDER_QUEUE };

/** One render job to add: its name is the kind, its data the request (ids only), its job id the event id. */
export interface RenderQueueJob {
  readonly name: string;
  readonly data: RenderRequest;
  readonly opts: JobsOptions & { readonly jobId: string };
}

/** The part of a BullMQ queue the publisher uses (a unit test passes a recording stand-in). */
export interface RenderQueueAdder {
  addBulk(jobs: readonly RenderQueueJob[]): Promise<unknown>;
}

/** ADR-0006 default: five attempts with exponential backoff; a failed render is kept for the dead-letter record. */
export function renderJobOptions(): JobsOptions {
  return {
    attempts: 5,
    backoff: { type: 'exponential', delay: 1_000 },
    removeOnComplete: { age: 7 * 24 * 3600 },
    removeOnFail: false,
  };
}

/** Adds the render job of each render-triggering event of a relayed batch; the other events are not its concern. */
export class RenderQueuePublisher implements EventPublisher {
  constructor(private readonly queue: RenderQueueAdder) {}

  async publish(events: readonly EventEnvelope[]): Promise<void> {
    const jobs: RenderQueueJob[] = [];
    for (const event of events) {
      const request = renderRequestFor(event);
      if (request === null) continue;
      // I5 slice 9 fix (R5): a copy is added at a lower priority; a first render carries none (BullMQ takes those first).
      const priority = RENDER_PRIORITY[request.kind];
      jobs.push({
        name: request.kind,
        data: request,
        opts: { ...renderJobOptions(), jobId: event.id, ...(priority === undefined ? {} : { priority }) },
      });
    }
    if (jobs.length > 0) await this.queue.addBulk(jobs);
  }
}

/** Publishes each batch to every publisher in order; a failure stops the batch, so the relay rolls it back whole. */
export class FanOutPublisher implements EventPublisher {
  constructor(private readonly publishers: readonly EventPublisher[]) {}

  async publish(events: readonly EventEnvelope[]): Promise<void> {
    for (const publisher of this.publishers) await publisher.publish(events);
  }
}

/** The BullMQ queue of the renders, as a publisher's adder. */
export function bullMqRenderAdder(queue: Queue): RenderQueueAdder {
  return { addBulk: (jobs) => queue.addBulk(jobs.map((j) => ({ name: j.name, data: j.data, opts: j.opts }))) };
}
