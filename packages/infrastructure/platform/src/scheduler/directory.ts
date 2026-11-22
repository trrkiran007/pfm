import type { Pool } from '../db/pool';
import type { TenantDirectory } from './scheduler';

/**
 * Enumerates active tenants on the `ps_system` pool (BYPASSRLS, ADR-0004). Read-only and ids only; no tenant data
 * leaves this query. m18: the read runs in its own READ ONLY transaction on one connection, so it is never a bare
 * statement outside a transaction (CLAUDE.md section 6).
 *
 * Column-level grant from migration 0024: ps_system reads `tenancy.tenant (id, status)` only.
 */
export class SystemTenantDirectory implements TenantDirectory {
  constructor(private readonly systemPool: Pool) {}

  async activeTenantIds(): Promise<readonly string[]> {
    const client = await this.systemPool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM tenancy.tenant WHERE status = 'active' ORDER BY id`,
      );
      await client.query('COMMIT');
      return rows.map((r) => r.id);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
