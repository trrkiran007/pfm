// The BullMQ processor of the domain-events queue (ADR-0006, BR-COM-04): one queue attempt of an event, delivered to every
// consumer under its own retry budget (slice 7 prep). A consumer whose budget runs out is dead-lettered on its own, keyed by
// the event id and the consumer, so one exhausted consumer never dead-letters or blocks another.
import { EventEnvelopeSchema, type EventEnvelope } from '@propsquare/contracts';
import { recordDeadLetter, type AlertSink, type Pool } from '@propsquare/platform';
import type { IdGenerator } from '@propsquare/shared-kernel';
import type { EventDispatcher, ExhaustedDelivery } from './dispatcher';

/** The job as the processor reads it: its payload and the attempt the queue started (BullMQ attemptsStarted). */
export interface EventJob {
  readonly data: unknown;
  readonly attemptsStarted: number;
}

export interface EventProcessorDeps {
  readonly dispatcher: EventDispatcher;
  /** A consumer's budget ran out: records the dead letter (see deadLetterOnExhausted). */
  readonly onExhausted: (exhausted: ExhaustedDelivery) => Promise<void>;
}

/** The processor of one queue attempt. A malformed envelope throws, so the queue retries and then dead-letters the job. */
export function eventProcessor(deps: EventProcessorDeps): (job: EventJob) => Promise<void> {
  return async (job) => {
    const event = EventEnvelopeSchema.parse(job.data) as EventEnvelope;
    await deps.dispatcher.deliver(event, job.attemptsStarted, deps.onExhausted);
  };
}

/**
 * The dead letter of an exhausted consumer: one row per (queue, event id, consumer), with the attempts the queue made and
 * the dead-letter alert (NFR-13). Ids and codes only in the alert; the payload is the event, as the queue stores it.
 */
export function deadLetterOnExhausted(deps: {
  readonly systemPool: Pool;
  readonly queue: string;
  readonly ids: IdGenerator;
  readonly alerts: AlertSink;
}): (exhausted: ExhaustedDelivery) => Promise<void> {
  return (exhausted) =>
    recordDeadLetter(
      deps.systemPool,
      {
        queue: deps.queue,
        jobId: `${exhausted.event.id}:${exhausted.consumer}`,
        jobName: exhausted.event.type,
        tenantId: exhausted.event.tenantId,
        payload: exhausted.event,
        error: exhausted.error,
        attempts: exhausted.attempts,
      },
      { ids: deps.ids, alerts: deps.alerts },
    );
}
