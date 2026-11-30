import {
  EVENT_TYPE_RE,
  PAID_BOOKING_NEW_EVENT_TYPES,
  assertProducerEventPayload,
  type EventEnvelope,
} from '@propsquare/contracts';
import { isUuid, type Clock, type IdGenerator } from '@propsquare/shared-kernel';
import { quoteSchema } from '../db/identifiers';
import type { PoolClient } from '../db/pool';

export interface NewOutboxEvent<P extends Record<string, unknown> = Record<string, unknown>> {
  readonly type: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly aggregateId: string;
  readonly payload: P;
  readonly traceparent?: string | null;
}

/**
 * Append an event to `<schema>.outbox_event` inside the caller's transaction (ADR-0006). The event
 * commits or rolls back together with the business change — never publish directly to Redis.
 * Call it with the same `client` the business write used (Tx.client).
 */
export async function appendOutboxEvent<P extends Record<string, unknown>>(
  client: PoolClient,
  schema: string,
  event: NewOutboxEvent<P>,
  deps: { ids: IdGenerator; clock: Clock },
): Promise<EventEnvelope<P>> {
  if (!EVENT_TYPE_RE.test(event.type)) throw new Error(`invalid event type: ${event.type}`);
  for (const [k, v] of [
    ['tenantId', event.tenantId],
    ['aggregateId', event.aggregateId],
  ] as const) {
    if (!isUuid(v)) throw new Error(`${k} must be a UUID`);
  }
  if (event.propertyId !== null && !isUuid(event.propertyId)) throw new Error('propertyId must be a UUID or null');
  // I6 slice 0 fix (OQ-128): producers strict. A new paid-booking event is parsed with its strict producer schema, as the
  // insert below serialises it (bigint money as digit strings), before anything is written. Released types are unchanged.
  if (PAID_BOOKING_NEW_EVENT_TYPES.includes(event.type))
    assertProducerEventPayload(event.type, JSON.parse(JSON.stringify(event.payload, bigintReplacer)));

  const envelope: EventEnvelope<P> = {
    id: deps.ids.next(),
    type: event.type,
    occurredAt: deps.clock.now().toISOString(),
    tenantId: event.tenantId,
    propertyId: event.propertyId,
    aggregateId: event.aggregateId,
    payload: event.payload,
    traceparent: event.traceparent ?? null,
  };

  await client.query(
    `INSERT INTO ${quoteSchema(schema)}.outbox_event
       (id, tenant_id, property_id, type, aggregate_id, payload, traceparent, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
    [
      envelope.id,
      envelope.tenantId,
      envelope.propertyId,
      envelope.type,
      envelope.aggregateId,
      JSON.stringify(envelope.payload, bigintReplacer),
      envelope.traceparent,
      envelope.occurredAt,
    ],
  );
  return envelope;
}

/** Money and counters are bigint; JSON carries them as decimal strings. */
export function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}
