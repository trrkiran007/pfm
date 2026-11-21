import type { EventEnvelope } from '@propsquare/contracts';
import { quoteSchema } from '../db/identifiers';
import type { Pool } from '../db/pool';
import { withSystemTransaction } from '../db/tenant-context';

/** Port: where relayed events go. BullMQ in production; an in-memory fake in tests. */
export interface EventPublisher {
  /** Must be idempotent per envelope id (BullMQ: jobId = event id). */
  publish(events: readonly EventEnvelope[]): Promise<void>;
}

interface OutboxRow {
  id: string;
  tenant_id: string;
  property_id: string | null;
  type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
  traceparent: string | null;
  occurred_at: Date;
}

export interface RelayResult {
  readonly schema: string;
  readonly published: number;
  readonly error?: string;
}

/**
 * Drain one batch from `<schema>.outbox_event` (ADR-0006). Runs on the `ps_system` pool because the
 * relay is cross-tenant. Rows are claimed with FOR UPDATE SKIP LOCKED so several relays can run.
 * If publishing fails the transaction rolls back (rows stay unpublished) and the failure is
 * recorded; a crash after publish but before commit re-publishes, which is safe because
 * publishers are idempotent per event id and consumers dedupe through their inbox.
 */
export async function relayOutboxBatch(
  systemPool: Pool,
  schema: string,
  publisher: EventPublisher,
  opts: { batchSize?: number } = {},
): Promise<RelayResult> {
  const table = `${quoteSchema(schema)}.outbox_event`;
  const batchSize = opts.batchSize ?? 100;
  try {
    const published = await withSystemTransaction(systemPool, async ({ client }) => {
      const { rows } = await client.query<OutboxRow>(
        `SELECT id, tenant_id, property_id, type, aggregate_id, payload, traceparent, occurred_at
           FROM ${table}
          WHERE published_at IS NULL
          ORDER BY id
          LIMIT $1
          FOR UPDATE SKIP LOCKED`,
        [batchSize],
      );
      if (rows.length === 0) return 0;
      await publisher.publish(rows.map(toEnvelope));
      await client.query(
        `UPDATE ${table} SET published_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = ANY($1::uuid[])`,
        [rows.map((r) => r.id)],
      );
      return rows.length;
    });
    return { schema, published };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await systemPool
      .query(
        `UPDATE ${table} SET attempts = attempts + 1, last_error = $2
          WHERE id IN (SELECT id FROM ${table} WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)`,
        [batchSize, message.slice(0, 500)],
      )
      .catch(() => undefined);
    return { schema, published: 0, error: message };
  }
}

function toEnvelope(row: OutboxRow): EventEnvelope {
  return {
    id: row.id,
    type: row.type,
    occurredAt: new Date(row.occurred_at).toISOString(),
    tenantId: row.tenant_id,
    propertyId: row.property_id,
    aggregateId: row.aggregate_id,
    payload: row.payload,
    traceparent: row.traceparent,
  };
}

/** Periodic relay loop over every configured context schema. Returns a stop function. */
export function startOutboxRelay(opts: {
  systemPool: Pool;
  schemas: readonly string[];
  publisher: EventPublisher;
  intervalMs: number;
  batchSize: number;
  onResult?: (result: RelayResult) => void;
}): () => Promise<void> {
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  const tick = async () => {
    for (const schema of opts.schemas) {
      if (stopped) return;
      let result: RelayResult;
      do {
        result = await relayOutboxBatch(opts.systemPool, schema, opts.publisher, { batchSize: opts.batchSize });
        opts.onResult?.(result);
      } while (!stopped && !result.error && result.published === opts.batchSize);
    }
  };
  const timer = setInterval(() => {
    running = running.then(tick).catch(() => undefined);
  }, opts.intervalMs);
  return async () => {
    stopped = true;
    clearInterval(timer);
    await running;
  };
}
