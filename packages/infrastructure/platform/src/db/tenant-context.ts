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
  begin: 'BEGIN' | 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' = 'BEGIN',
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(begin);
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
  return withRequestTransaction(pool, { tenantId: ctx.tenantId, propertyId: ctx.propertyId ?? null }, fn);
}

/**
 * Full request context for RLS (ADR-0004, ADR-0012):
 * - tenantId / propertyId: tenant and property policies (null = unset, fails closed for tenant tables)
 * - userId: lets a user read their own grants across tenants (identity.role_assignment)
 * - scope 'platform': read-only platform console access; set ONLY after verifying a platform admin
 */
export interface RequestDbContext {
  readonly tenantId: string | null;
  readonly propertyId?: string | null;
  readonly userId?: string | null;
  readonly scope?: 'tenant' | 'platform';
  /**
   * I4 slice 5 (m13): a read-only snapshot at REPEATABLE READ, so the planning reads of one moment see one state. Set by the
   * caller; the RLS context is set the same way as for every other transaction.
   */
  readonly snapshot?: 'repeatable_read_read_only';
}

export function withRequestTransaction<T>(pool: Pool, ctx: RequestDbContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (const [name, value] of [
    ['tenantId', ctx.tenantId],
    ['propertyId', ctx.propertyId],
    ['userId', ctx.userId],
  ] as const) {
    if (value != null && !isUuid(value)) throw new TenantContextError(`${name} must be a lower-case UUID`);
  }
  if (ctx.scope !== undefined && ctx.scope !== 'tenant' && ctx.scope !== 'platform')
    throw new TenantContextError('invalid scope');
  return inTransaction(
    pool,
    async (client) => {
      await client.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.property_id', $2, true),
                set_config('app.user_id', $3, true), set_config('app.scope', $4, true)`,
        [ctx.tenantId ?? '', ctx.propertyId ?? '', ctx.userId ?? '', ctx.scope ?? 'tenant'],
      );
    },
    fn,
    ctx.snapshot === 'repeatable_read_read_only' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN',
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
