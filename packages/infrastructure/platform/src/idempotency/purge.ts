import type { PoolClient } from '../db/pool';
import { quoteSchema } from '../db/identifiers';

export interface PurgeIdempotencyKeysOptions {
  /** The context schema whose `idempotency_key` table is purged. */
  readonly schema: string;
  /**
   * Claims created at or before this instant are expired (ADR-0007 retention): the ledger treats a claim as expired
   * once `now - created_at >= retention`, so the caller passes `now - retention`.
   */
  readonly cutoff: Date;
  /** Rows deleted in this call. Bounded so a purge never holds a long transaction (m2, m17). */
  readonly batchSize: number;
}

/**
 * m2: deletes one batch of expired idempotency keys inside the caller's transaction. Runs under the tenant's RLS
 * context, so it only ever deletes that tenant's rows. Returns the number deleted; a full batch means more may remain.
 */
export async function purgeExpiredIdempotencyKeys(
  client: PoolClient,
  opts: PurgeIdempotencyKeysOptions,
): Promise<number> {
  if (!Number.isInteger(opts.batchSize) || opts.batchSize < 1) throw new Error('batchSize must be a positive integer');
  const table = `${quoteSchema(opts.schema)}.idempotency_key`;
  const result = await client.query(
    `DELETE FROM ${table}
      WHERE (tenant_id, key) IN (
        SELECT tenant_id, key FROM ${table} WHERE created_at <= $1 ORDER BY created_at, key LIMIT $2)`,
    [opts.cutoff, opts.batchSize],
  );
  return result.rowCount ?? 0;
}
