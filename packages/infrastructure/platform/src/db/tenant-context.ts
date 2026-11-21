import { isUuid } from '@propsquare/shared-kernel';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool, PoolClient } from './pool';

/** Tenant and (optionally) property the current unit of work runs for (section 5, ADR-0004). */
export interface TenantContext {
  readonly tenantId: string;
  /** Unset for tenant-wide work (portfolio views); property scoping is then enforced by authorisation. */
  readonly propertyId?: string | null;
}

/** A transaction handle: raw client for hand-written SQL plus a Drizzle instance bound to the same connection. */
export interface Tx {
  readonly client: PoolClient;
  readonly db: NodePgDatabase;
}

export class TenantContextError extends Error {}

async function inTransaction<T>(
  pool: Pool,
  setup: (client: PoolClient) => Promise<void>,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await setup(client);
    const result = await fn({ client, db: drizzle(client) });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Run `fn` in a transaction whose RLS context is set with transaction-local `set_config(..., true)`.
 * The setting disappears at COMMIT/ROLLBACK, so pooled connections (and PgBouncer transaction mode)
 * never carry one tenant's context into another request. Values are bound parameters, never interpolated.
 */
export function withTenantTransaction<T>(pool: Pool, ctx: TenantContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!isUuid(ctx.tenantId)) throw new TenantContextError('tenantId must be a lower-case UUID');
  if (ctx.propertyId != null && !isUuid(ctx.propertyId))
    throw new TenantContextError('propertyId must be a lower-case UUID');
  return inTransaction(
    pool,
    async (client) => {
      await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true)", [
        ctx.tenantId,
        ctx.propertyId ?? '',
      ]);
    },
    fn,
  );
}

/**
 * Transaction on the `ps_system` pool with no tenant context. Only for the outbox relay and
 * cross-tenant schedulers that enumerate and fan out (ADR-0004). Per-tenant work must switch to
 * `withTenantTransaction` on the `ps_app` pool.
 */
export function withSystemTransaction<T>(systemPool: Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return inTransaction(systemPool, async () => undefined, fn);
}
