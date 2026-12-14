import { abort, appError, AppErrorCodes, type EventOutbox, type OutboxEvent } from '@propsquare/application-kernel';
import type {
  JoinCodeTarget,
  ResidencyScope,
  ResidencyTx,
  ResidencyUnitOfWork,
} from '@propsquare/application-residency';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import { appendOutboxEvent, withRequestTransaction, type Pool, type PoolClient } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { sql } from 'drizzle-orm';
import { DrizzleMemberAudienceRepository } from './audience-repository';
import {
  DrizzleFamilyInvitationRepository,
  DrizzleInboxRepository,
  DrizzleJoinCodeRepository,
  DrizzleJoinRequestRepository,
  DrizzleMemberRepository,
  DrizzleOccupancyRepository,
  DrizzlePropertySettingRepository,
} from './repositories';

export const RESIDENCY_SCHEMA = 'residency';

export interface ResidencyInfraDeps {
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

/** PostgreSQL error codes that a residency write maps to a domain answer instead of a 500. */
const EXCLUSION_VIOLATION = '23P01';
const UNIQUE_VIOLATION = '23505';

/**
 * m2: the message of a unique violation, chosen by the violated constraint (migrations 0011, 0013, 0015, 0020).
 * Messages name no contact data. An unknown constraint gets a generic conflict message.
 */
const CONSTRAINT_CONFLICTS: Readonly<Record<string, string>> = {
  member_no_per_property: 'A member with the same member number already exists in this property',
  member_mobile_per_property: 'A member with the same mobile or email already exists in this property',
  member_email_per_property: 'A member with the same mobile or email already exists in this property',
  member_user_per_property: 'This user is already a member of the property',
  join_code_active_per_property: 'An active join code already exists for this property',
  join_request_pending_per_user: 'You already have a pending request for this property',
  family_invitation_pending_target: 'A pending family invitation already exists for this unit and contact',
};

/**
 * The PostgreSQL code and constraint of a failed query. Drizzle wraps driver errors, so the fields sit on the
 * error's `cause` when they are not on the error itself (m2: the 23505 mapping never saw them before).
 */
export function pgErrorOf(e: unknown): { code?: string; constraint?: string } {
  const top = (e ?? {}) as { code?: string; constraint?: string; cause?: unknown };
  const cause = (top.cause ?? {}) as { code?: string; constraint?: string };
  return { code: top.code ?? cause.code, constraint: top.constraint ?? cause.constraint };
}

export function uniqueViolationMessage(constraint: string | undefined): string {
  return (constraint && CONSTRAINT_CONFLICTS[constraint]) || 'The record conflicts with an existing one';
}

/**
 * Every residency unit of work is one PostgreSQL transaction with the RLS context of its scope. The
 * MEM-03 exclusion constraint and the per-property unique indexes turn races into 409s.
 */
export class PgResidencyUnitOfWork implements ResidencyUnitOfWork {
  constructor(private readonly d: ResidencyInfraDeps) {}

  run<T>(scope: ResidencyScope, fn: (tx: ResidencyTx) => Promise<T>): Promise<T> {
    const tenantId = scope.tenantId;
    const rlsPropertyId = scope.tenantWide ? null : (scope.propertyId ?? null);
    const dataPropertyId = scope.propertyId ?? null;
    const actor = scope.userId ?? null;
    return withRequestTransaction(
      this.d.pool,
      { tenantId, propertyId: rlsPropertyId, userId: actor },
      async ({ client, db }) => {
        try {
          return await fn({
            members: new DrizzleMemberRepository(db, tenantId, dataPropertyId, actor),
            audience: new DrizzleMemberAudienceRepository(db, tenantId, dataPropertyId),
            occupancies: new DrizzleOccupancyRepository(db, tenantId, dataPropertyId, actor),
            joinCodes: new DrizzleJoinCodeRepository(db, tenantId, dataPropertyId),
            joinRequests: new DrizzleJoinRequestRepository(db, tenantId, dataPropertyId, actor),
            familyInvitations: new DrizzleFamilyInvitationRepository(db, tenantId, dataPropertyId, actor),
            settings: new DrizzlePropertySettingRepository(db, tenantId, dataPropertyId),
            inbox: new DrizzleInboxRepository(db),
            audit: new PgAuditRecorder(client, this.d),
            outbox: new SchemaOutbox(client, RESIDENCY_SCHEMA, this.d),
          });
        } catch (e) {
          const pg = pgErrorOf(e);
          if (pg.code === EXCLUSION_VIOLATION)
            abort(appError(AppErrorCodes.INVALID_STATE, 'A unit can have only one primary billing contact at a time'));
          if (pg.code === UNIQUE_VIOLATION)
            abort(appError(AppErrorCodes.CONFLICT, uniqueViolationMessage(pg.constraint)));
          throw e;
        }
      },
    );
  }

  /**
   * IAM-04: resolves a submitted code through the SECURITY DEFINER lookup (migration 0014). The narrow lookup
   * is the only global read, and it returns one row for one code. Runs without a tenant context.
   */
  resolveJoinCode(code: string, userId: string): Promise<JoinCodeTarget | null> {
    return withRequestTransaction(this.d.pool, { tenantId: null, propertyId: null, userId }, async ({ db }) => {
      const res = await db.execute(
        sql`SELECT tenant_id, property_id, join_code_id FROM residency.resolve_join_code(${code})`,
      );
      const row = res.rows[0] as { tenant_id: string; property_id: string; join_code_id: string } | undefined;
      return row ? { tenantId: row.tenant_id, propertyId: row.property_id, joinCodeId: row.join_code_id } : null;
    });
  }
}
