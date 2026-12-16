import type { EventEnvelope } from '@propsquare/contracts';
import { DEFAULT_EVENT_ATTEMPTS } from './bookings/notification-attempts';

/**
 * A consumer of one event type. Handlers must be idempotent: they record (consumer, event id) in
 * their context's inbox in the same transaction as their effect (ADR-0006).
 */
export interface EventHandler {
  /** Stable consumer name, used as the inbox key, e.g. "communications.invoice-posted-notifier". */
  readonly consumer: string;
  readonly eventType: string;
  /**
   * Retry budget of this consumer (slice 7 prep): the attempt on which its failure is final and dead-lettered. Each consumer
   * of an event type keeps its own budget; the default is ADR-0006's 5 attempts.
   */
  readonly attempts?: number;
  handle(event: EventEnvelope): Promise<void>;
}

/** A consumer whose retry budget ran out: its failure is final for that consumer only (BR-COM-04). */
export interface ExhaustedDelivery {
  readonly event: EventEnvelope;
  readonly consumer: string;
  /** The queue attempt on which the budget ran out (the attempts the queue actually made). */
  readonly attempts: number;
  /** The failure message: ids and codes only, never a payload. */
  readonly error: string;
}

/** R25 M4: an error that defers the delivery (intake's NoticeDeferred carries `deferred: true`); it is not a failure. */
export function isDeferral(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { deferred?: unknown }).deferred === true;
}

/**
 * R25 M4: every consumer that failed in this attempt deferred (the tenant's preference backfill is pending). The queue waits and
 * delivers again; the attempt is not one of the consumers' budget and nothing is dead-lettered.
 */
export class DeliveryDeferred extends Error {
  readonly deferred = true;

  constructor(
    readonly eventId: string,
    readonly consumers: readonly string[],
  ) {
    super(`event ${eventId} is deferred for ${consumers.join(', ')}`);
    this.name = 'DeliveryDeferred';
  }
}

export interface DispatchOutcome {
  readonly handled: readonly string[];
  readonly unrouted: boolean;
}

/** Routes a relayed event to every handler registered for its type. No handlers exist in I0. */
export class EventDispatcher {
  private readonly byType = new Map<string, EventHandler[]>();

  register(handler: EventHandler): this {
    const list = this.byType.get(handler.eventType) ?? [];
    if (list.some((h) => h.consumer === handler.consumer)) {
      throw new Error(`duplicate consumer ${handler.consumer} for ${handler.eventType}`);
    }
    list.push(handler);
    this.byType.set(handler.eventType, list);
    return this;
  }

  /** Runs handlers sequentially; the first failure rejects so BullMQ retries the job (handlers dedupe). */
  async dispatch(event: EventEnvelope): Promise<DispatchOutcome> {
    const handlers = this.byType.get(event.type) ?? [];
    for (const h of handlers) await h.handle(event);
    return { handled: handlers.map((h) => h.consumer), unrouted: handlers.length === 0 };
  }

  /**
   * Slice 7 prep: one queue attempt of an event, with the retry budget of each consumer. A consumer that is past its budget
   * is not called again. A consumer that fails before its budget is spent makes the attempt fail (the queue retries it, and
   * the other consumers are deduplicated by their inboxes); a consumer that fails on its last attempt is reported through
   * `onExhausted` and no longer holds the job back, so the other consumers are untouched by its exhaustion. R25 M4: a consumer
   * that defers is never exhausted; when deferrals are the only failures the attempt fails with `DeliveryDeferred` (the queue
   * waits without counting it), otherwise the attempt is retried as a failure.
   */
  async deliver(
    event: EventEnvelope,
    attempt: number,
    onExhausted: (exhausted: ExhaustedDelivery) => Promise<void>,
  ): Promise<void> {
    const retrying: string[] = [];
    const deferred: string[] = [];
    for (const h of this.byType.get(event.type) ?? []) {
      const budget = h.attempts ?? DEFAULT_EVENT_ATTEMPTS;
      if (attempt > budget) continue;
      try {
        await h.handle(event);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isDeferral(error)) deferred.push(h.consumer);
        else if (attempt < budget) retrying.push(h.consumer);
        else await onExhausted({ event, consumer: h.consumer, attempts: attempt, error: message.slice(0, 500) });
      }
    }
    if (retrying.length > 0)
      throw new Error(`event ${event.id} is retried for ${[...retrying, ...deferred].join(', ')}`);
    if (deferred.length > 0) throw new DeliveryDeferred(event.id, deferred);
  }

  /** The attempts of the job of an event: the largest retry budget among its consumers (BullMQ job attempts). */
  attemptsFor(eventType: string): number {
    const handlers = this.byType.get(eventType) ?? [];
    if (handlers.length === 0) return DEFAULT_EVENT_ATTEMPTS;
    return Math.max(...handlers.map((h) => h.attempts ?? DEFAULT_EVENT_ATTEMPTS));
  }

  get eventTypes(): string[] {
    return [...this.byType.keys()];
  }

  /** I6 slice 8 fix F12 (ADR-0006): the consumer names registered for an event type, in dispatch order. */
  consumersOf(eventType: string): string[] {
    return (this.byType.get(eventType) ?? []).map((h) => h.consumer);
  }

  /** Outbox schemas the registered consumers read from: the context prefix of each event type (m6). */
  get sourceSchemas(): string[] {
    return [...new Set([...this.byType.keys()].map(contextSchemaOf))];
  }
}

/** `property-registry.unit.created.v1` → `property_registry`; `identity.invitation.accepted.v1` → `identity`. */
export function contextSchemaOf(eventType: string): string {
  return (eventType.split('.')[0] ?? '').replace(/-/g, '_');
}

/**
 * m6 (ADR-0006): the worker refuses to start when a registered consumer reads from a context whose outbox is
 * not drained (OUTBOX_SCHEMAS), because such events would never be relayed and never be consumed.
 */
export function assertOutboxCoverage(sourceSchemas: readonly string[], configured: readonly string[]): void {
  const missing = sourceSchemas.filter((s) => !configured.includes(s));
  if (missing.length > 0)
    throw new Error(
      `OUTBOX_SCHEMAS does not drain the source schema(s) of registered consumers: ${missing.join(', ')}`,
    );
}
