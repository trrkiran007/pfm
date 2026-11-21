import type { DbScope, EventOutbox, OutboxEvent } from '@propsquare/application-kernel';
import type { TenancyTx, TenancyUnitOfWork } from '@propsquare/application-tenancy';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import { appendOutboxEvent, withRequestTransaction, type Pool, type PoolClient } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import {
  DrizzleCatalogRepository,
  DrizzleFeatureFlagRepository,
  DrizzlePropertyRepository,
  DrizzleTenantRepository,
} from './repositories';

export const TENANCY_SCHEMA = 'tenancy';

export interface TenancyInfraDeps {
  readonly pool: Pool;
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/** Outbox adapter for one transaction (ADR-0006). */
export class SchemaOutbox implements EventOutbox {
  constructor(
    private readonly client: PoolClient,
    private readonly schema: string,
    private readonly deps: { ids: IdGenerator; clock: Clock },
  ) {}
  async append(event: OutboxEvent): Promise<void> {
    await appendOutboxEvent(this.client, this.schema, event, this.deps);
  }
}

/** Every tenancy unit of work is one PostgreSQL transaction with the RLS context of `scope`. */
export class PgTenancyUnitOfWork implements TenancyUnitOfWork {
  constructor(private readonly d: TenancyInfraDeps) {}

  run<T>(scope: DbScope, fn: (tx: TenancyTx) => Promise<T>): Promise<T> {
    return withRequestTransaction(this.d.pool, scope, ({ client, db }) => {
      const actor = scope.userId ?? null;
      return fn({
        tenants: new DrizzleTenantRepository(db, actor),
        properties: new DrizzlePropertyRepository(db, actor),
        catalog: new DrizzleCatalogRepository(db),
        flags: new DrizzleFeatureFlagRepository(db, this.d.ids),
        audit: new PgAuditRecorder(client, this.d),
        outbox: new SchemaOutbox(client, TENANCY_SCHEMA, this.d),
      });
    });
  }
}
