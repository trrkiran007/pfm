import pg from 'pg';

// Return int8 (bigint) columns as BigInt, never as lossy JS numbers (BR-MNY-01).
pg.types.setTypeParser(pg.types.builtins.INT8, (value: string) => BigInt(value));

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;

export interface PoolOptions {
  connectionString: string;
  max?: number;
  applicationName?: string;
  statementTimeoutMs?: number;
  /** B2: how long a request waits for a free connection before it fails, instead of waiting forever. */
  connectionTimeoutMs?: number;
}

/**
 * One pool per database role: `ps_app` for request/job work, `ps_system` for the outbox relay and
 * cross-tenant schedulers only (ADR-0004). Never share a pool across roles.
 */
export function createPool(opts: PoolOptions): Pool {
  return new pg.Pool({
    connectionString: opts.connectionString,
    max: opts.max ?? 10,
    application_name: opts.applicationName ?? 'propsquare',
    statement_timeout: opts.statementTimeoutMs ?? 30_000,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: opts.connectionTimeoutMs ?? 10_000,
  });
}

/** Cheap connectivity probe for readiness checks. */
export async function pingDatabase(pool: Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
