import { integer, jsonb, pgSchema, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Drizzle mapping of the `communications` schema (ADR-0018). Migration 0113 is authoritative. Slice 0 holds the context's own
 * outbox, inbox and idempotency tables (ADR-0006); templates, preferences, messages, reminders, announcements and usage arrive
 * with their slices.
 */
export const COMMUNICATIONS_SCHEMA = 'communications';
export const communications = pgSchema(COMMUNICATIONS_SCHEMA);

/** The tables of migration 0113, in creation order. */
export const COMMUNICATIONS_FOUNDATION_TABLES = ['outbox_event', 'inbox_event', 'idempotency_key'] as const;

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const outboxEvent = communications.table('outbox_event', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  propertyId: uuid('property_id'),
  type: text('type').notNull(),
  aggregateId: uuid('aggregate_id').notNull(),
  payload: jsonb('payload').notNull(),
  traceparent: text('traceparent'),
  occurredAt: ts('occurred_at').notNull(),
  publishedAt: ts('published_at'),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
});

/** ADR-0006 inbox: a consumer's `(consumer, event id)` is recorded in the same transaction as its effect. */
export const inboxEvent = communications.table(
  'inbox_event',
  {
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    processedAt: ts('processed_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.consumer, t.eventId] })],
);

export const idempotencyKey = communications.table(
  'idempotency_key',
  {
    tenantId: uuid('tenant_id').notNull(),
    key: text('key').notNull(),
    requestHash: text('request_hash').notNull(),
    statusCode: integer('status_code'),
    response: jsonb('response'),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key] })],
);
