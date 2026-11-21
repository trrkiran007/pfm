import { z } from '../zod';
import { UuidSchema } from '../common';

/**
 * Outbox event envelope (ADR-0006). Payload schemas per event type live next to this file,
 * named `<context>.<aggregate>.<event>.v<n>`. Changes are additive; breaking change = new v<n>.
 */
export const EVENT_TYPE_RE = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.v[1-9]\d*$/;

export const EventEnvelopeSchema = z.object({
  id: UuidSchema,
  type: z.string().regex(EVENT_TYPE_RE),
  occurredAt: z.string().datetime(),
  tenantId: UuidSchema,
  propertyId: UuidSchema.nullable(),
  aggregateId: UuidSchema,
  payload: z.record(z.unknown()),
  traceparent: z.string().nullable(),
});
export type EventEnvelope<P extends Record<string, unknown> = Record<string, unknown>> = Omit<
  z.infer<typeof EventEnvelopeSchema>,
  'payload'
> & { payload: P };

/** BullMQ queue carrying relayed domain events. */
export const DOMAIN_EVENTS_QUEUE = 'domain-events';
