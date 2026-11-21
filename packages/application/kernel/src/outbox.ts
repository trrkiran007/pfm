/** An event to publish through the context's outbox in the current transaction (ADR-0006). */
export interface OutboxEvent<P extends Record<string, unknown> = Record<string, unknown>> {
  readonly type: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly aggregateId: string;
  readonly payload: P;
}

export interface EventOutbox {
  append(event: OutboxEvent): Promise<void>;
}
