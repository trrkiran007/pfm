import type { Pool } from '../db/pool';
import type { TenantDirectory } from './scheduler';

/**
 * Enumerates active tenants on the `ps_system` pool (BYPASSRLS, ADR-0004). Read-only and ids only; no tenant data
 * leaves this query.
 *
 * REQUIRES A GRANT that no migration in this repository gives yet: `GRANT SELECT (id, status) ON tenancy.tenant TO
 * ps_system`. Until it is granted this query fails with permission denied and the parent job dead-letters (no silent
 * fan-out). The grant is recorded as an I3 open item; it is not added here because migrations are forward-only and
 * owned by the migration stream.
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
