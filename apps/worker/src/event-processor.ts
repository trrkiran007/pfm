// The BullMQ processor of the domain-events queue (ADR-0006, BR-COM-04): one queue attempt of an event, delivered to every
// consumer under its own retry budget (slice 7 prep). A consumer whose budget runs out is dead-lettered on its own, keyed by
// the event id and the consumer, so one exhausted consumer never dead-letters or blocks another.
import { DOMAIN_EVENTS_QUEUE, EventEnvelopeSchema, type EventEnvelope } from '@propsquare/contracts';
import { hasEndedFailed, recordDeadLetter, type AlertSink, type Pool } from '@propsquare/platform';
import type { IdGenerator } from '@propsquare/shared-kernel';
import { DeliveryDeferred, type EventDispatcher, type ExhaustedDelivery } from './dispatcher';

/** The job as the processor reads it: its payload and the attempt the queue started (BullMQ attemptsStarted). */
export interface EventJob {
  readonly data: unknown;
  readonly attemptsStarted: number;
  /** R25 M4: how many of the starts were deferrals (they are not attempts of any consumer's budget). */
  readonly deferrals?: number;
  /** R25 M4: makes the job wait `delayMs` and come back without counting a failed attempt (BullMQ moveToDelayed). */
  defer?(delayMs: number): Promise<void>;
}

/** R25 M4: the wait after the n-th deferral (from 0): 1 s doubled per deferral, at most a minute. */
export function deferDelayMs(deferrals: number): number {
  return Math.min(60_000, 1_000 * 2 ** Math.max(0, deferrals));
}

export interface EventProcessorDeps {
  readonly dispatcher: EventDispatcher;
  /** A consumer's budget ran out: records the dead letter (see deadLetterOnExhausted). */
  readonly onExhausted: (exhausted: ExhaustedDelivery) => Promise<void>;
  /**
   * I5 slice 9 fix (C9, CLAUDE.md section 9: no silent drops): an event no consumer of this worker handles (a render-only event,
   * or a consumer not deployed) is reported with its ids and type, never acknowledged without a trace.
   */
  readonly onUnrouted?: (event: {
    readonly eventId: string;
    readonly type: string;
    readonly tenantId: string;
    readonly propertyId: string | null;
  }) => void;
}

/** The processor of one queue attempt. A malformed envelope throws, so the queue retries and then dead-letters the job. */
export function eventProcessor(deps: EventProcessorDeps): (job: EventJob) => Promise<void> {
  return async (job) => {
    const event = EventEnvelopeSchema.parse(job.data) as EventEnvelope;
    if (!deps.dispatcher.eventTypes.includes(event.type))
      deps.onUnrouted?.({
        eventId: event.id,
        type: event.type,
        tenantId: event.tenantId,
        propertyId: event.propertyId,
      });
    const deferrals = job.deferrals ?? 0;
    try {
      await deps.dispatcher.deliver(event, job.attemptsStarted - deferrals, deps.onExhausted);
    } catch (error) {
      // R25 M4: a deferral waits (and is not dead-lettered); every other failure is retried by the queue as before.
      if (error instanceof DeliveryDeferred && job.defer) await job.defer(deferDelayMs(deferrals));
      throw error;
    }
  };
}

/**
 * The dead letter of an exhausted consumer: one row per (queue, event id, consumer), with the attempts the queue made and
 * the dead-letter alert (NFR-13). Like the failed hook (A1, m12; CLAUDE.md section 10), it keeps the envelope's id fields only
 * (event id, type, tenant, property and aggregate): no payload content reaches the dead letter or the alert.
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
        payload: envelopeIdsOf(exhausted.event),
        error: exhausted.error,
        attempts: exhausted.attempts,
      },
      { ids: deps.ids, alerts: deps.alerts },
    );
}

/** The job fields the domain-events dead-letter hook reads (a BullMQ Job satisfies it). */
export interface DomainEventFailedJob {
  readonly id?: string;
  readonly name: string;
  readonly data: unknown;
  readonly attemptsMade: number;
  getState(): Promise<string>;
}

/**
 * I5 slice 1 carry-over A1 (BR-COM-04, CLAUDE.md sections 10 and 1.14): the 'failed' hook of the domain-events queue. Only a job
 * in the failed set is dead-lettered (the job's own state decides, as for the render queue). The dead letter keeps the envelope's
 * id fields only (event id, type, tenant, property and aggregate); a job whose data does not parse keeps a fixed marker and its
 * byte length. No payload content reaches the dead letter, the log or the alert.
 */
export function domainEventDeadLetterOnFailed(deps: {
  readonly systemPool: Pool;
  readonly ids: IdGenerator;
  readonly alerts: AlertSink;
}): (job: DomainEventFailedJob | undefined, error: Error) => void {
  return (job, error) => {
    if (!job) return;
    void (async () => {
      if (!(await hasEndedFailed(job))) return;
      const letter = domainEventDeadLetterOf(job.data);
      await recordDeadLetter(
        deps.systemPool,
        {
          queue: DOMAIN_EVENTS_QUEUE,
          jobId: String(job.id),
          jobName: job.name,
          tenantId: letter.tenantId,
          payload: letter.payload,
          error: error.message,
          attempts: job.attemptsMade,
        },
        { ids: deps.ids, alerts: deps.alerts },
      );
    })().catch((e: unknown) =>
      deps.alerts.alert('dead_letter_state_unknown', {
        queue: DOMAIN_EVENTS_QUEUE,
        jobId: String(job.id),
        error: e instanceof Error ? e.message : String(e),
      }),
    );
  };
}

/** The id fields of an event envelope: what a domain-events dead letter keeps (never the payload). */
function envelopeIdsOf(e: Pick<EventEnvelope, 'id' | 'type' | 'tenantId' | 'propertyId' | 'aggregateId'>) {
  return { id: e.id, type: e.type, tenantId: e.tenantId, propertyId: e.propertyId, aggregateId: e.aggregateId };
}

function domainEventDeadLetterOf(data: unknown): { tenantId: string | null; payload: unknown } {
  const parsed = EventEnvelopeSchema.safeParse(data);
  if (parsed.success) {
    return { tenantId: parsed.data.tenantId, payload: envelopeIdsOf(parsed.data) };
  }
  return { tenantId: null, payload: { malformed: true, bytes: payloadBytes(data) } };
}

function payloadBytes(data: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(data) ?? 'null', 'utf8');
  } catch {
    return 0;
  }
}
