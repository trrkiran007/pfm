import type { EventOutbox, OutboxEvent } from '@propsquare/application-kernel';
import type { RegistryScope, RegistryTx, RegistryUnitOfWork } from '@propsquare/application-property-registry';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import { appendOutboxEvent, withRequestTransaction, type Pool, type PoolClient } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import {
  DrizzleAllotmentRepository,
  DrizzleDrawRunRepository,
  DrizzleParkingRepository,
  DrizzleStructureRepository,
  DrizzleUnitRepository,
  DrizzleUnitTypeRepository,
} from './repositories';

export const PROPERTY_REGISTRY_SCHEMA = 'property_registry';

export interface PropertyRegistryInfraDeps {
  readonly pool: Pool;
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/** Outbox adapter for one transaction (ADR-0006): the event row is written with the change. */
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

/** Every property-registry unit of work is one PostgreSQL transaction with the RLS context of its scope. */
export class PgPropertyRegistryUnitOfWork implements RegistryUnitOfWork {
  constructor(private readonly d: PropertyRegistryInfraDeps) {}

  run<T>(scope: RegistryScope, fn: (tx: RegistryTx) => Promise<T>): Promise<T> {
    const tenantId = scope.tenantId;
    // Every repository filters by the data property; RLS is property-scoped unless the work is tenant-wide.
    const dataPropertyId = scope.propertyId ?? '';
    const rlsPropertyId = scope.tenantWide ? null : (scope.propertyId ?? null);
    const actor = scope.userId ?? null;
    return withRequestTransaction(
      this.d.pool,
      { tenantId, propertyId: rlsPropertyId, userId: actor },
      ({ client, db }) =>
        fn({
          structure: new DrizzleStructureRepository(db, tenantId, dataPropertyId, actor, this.d.ids),
          unitTypes: new DrizzleUnitTypeRepository(db, dataPropertyId, actor),
          units: new DrizzleUnitRepository(db, tenantId, dataPropertyId, actor),
          parking: new DrizzleParkingRepository(db, tenantId, dataPropertyId, actor),
          allotments: new DrizzleAllotmentRepository(db, tenantId, dataPropertyId, actor),
          runs: new DrizzleDrawRunRepository(db, tenantId, dataPropertyId, actor),
          audit: new PgAuditRecorder(client, this.d),
          outbox: new SchemaOutbox(client, PROPERTY_REGISTRY_SCHEMA, this.d),
        }),
    );
  }
}
