import type { Pool } from '../db/pool';
import type { TenantDirectory } from './scheduler';

/**
 * Enumerates active tenants on the `ps_system` pool (BYPASSRLS, ADR-0004). Read-only and ids only; no tenant data
 * leaves this query.
 *
 * Column-level grant from migration 0024: ps_system reads `tenancy.tenant (id, status)` only.
 */
export class SystemTenantDirectory implements TenantDirectory {
  constructor(private readonly systemPool: Pool) {}

  async activeTenantIds(): Promise<readonly string[]> {
    const { rows } = await this.systemPool.query<{ id: string }>(
      `SELECT id FROM tenancy.tenant WHERE status = 'active' ORDER BY id`,
    );
    return rows.map((r) => r.id);
  }
}
