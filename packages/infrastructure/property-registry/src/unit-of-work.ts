import { abort, appError, AppErrorCodes, type EventOutbox, type OutboxEvent } from '@propsquare/application-kernel';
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

/** Unique constraints whose violation answers 409 with a message naming the rule (m2). */
const UNIQUE_MESSAGES: Readonly<Record<string, string>> = {
  unit_code_per_property: 'A unit with this code already exists in this property',
  unit_type_name_per_property: 'A unit type with this name already exists in this property',
  parking_allotment_one_active_space: 'The space already has an active allotment',
};

/** The SQLSTATE and constraint of a database error, whether the driver wrapped it or not (m2). */
function sqlError(e: unknown): { code?: string; constraint?: string; message: string } {
  const top = e as { code?: string; constraint?: string; message?: string; cause?: unknown };
  const cause = (top.cause ?? {}) as { code?: string; constraint?: string; message?: string };
  return {
    code: top.code ?? cause.code,
    constraint: top.constraint ?? cause.constraint,
    message: `${top.message ?? ''} ${cause.message ?? ''}`,
  };
}

/**
 * m2: the database answers a race or a rule with a SQLSTATE; a registry write maps it to a domain answer instead
 * of a 500. Anything else is rethrown.
 */
function mapSqlError(e: unknown): never {
  const { code, constraint, message } = sqlError(e);
  if (code === '23505')
    abort(
      appError(AppErrorCodes.CONFLICT, UNIQUE_MESSAGES[constraint ?? ''] ?? 'A record with this value already exists', [
        { constraint: constraint ?? null },
      ]),
    );
  if (code === '23514' && /immutable/.test(message))
    abort(appError(AppErrorCodes.INVALID_STATE, 'A confirmed parking draw is immutable (BR-PRK-07)'));
  if (code === '23514' && /pair key/.test(message))
    abort(appError(AppErrorCodes.CONFLICT, 'A tandem pair already has two spaces (M1)'));
  if (code === '40001' || code === '40P01')
    abort(appError(AppErrorCodes.CONFLICT, 'A concurrent change collided with this one; reload and retry'));
  throw e;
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
      async ({ client, db }) => {
        try {
          return await fn({
            structure: new DrizzleStructureRepository(db, tenantId, dataPropertyId, actor, this.d.ids),
            unitTypes: new DrizzleUnitTypeRepository(db, dataPropertyId, actor),
            units: new DrizzleUnitRepository(db, tenantId, dataPropertyId, actor),
            parking: new DrizzleParkingRepository(db, tenantId, dataPropertyId, actor),
            allotments: new DrizzleAllotmentRepository(db, tenantId, dataPropertyId, actor),
            runs: new DrizzleDrawRunRepository(db, tenantId, dataPropertyId, actor),
            audit: new PgAuditRecorder(client, this.d),
            outbox: new SchemaOutbox(client, PROPERTY_REGISTRY_SCHEMA, this.d),
          });
        } catch (e) {
          mapSqlError(e);
        }
      },
    );
  }
}
