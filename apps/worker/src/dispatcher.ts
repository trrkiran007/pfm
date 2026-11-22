import type { EventEnvelope } from '@propsquare/contracts';

/**
 * A consumer of one event type. Handlers must be idempotent: they record (consumer, event id) in
 * their context's inbox in the same transaction as their effect (ADR-0006).
 */
export interface EventHandler {
  /** Stable consumer name, used as the inbox key, e.g. "communications.invoice-posted-notifier". */
  readonly consumer: string;
  readonly eventType: string;
  handle(event: EventEnvelope): Promise<void>;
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

  get eventTypes(): string[] {
    return [...this.byType.keys()];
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
