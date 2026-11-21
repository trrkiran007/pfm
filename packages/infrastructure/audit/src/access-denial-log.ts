import type { AccessDenialLog } from '@propsquare/application-kernel';
import { withRequestTransaction, type Pool } from '@propsquare/platform';
import type { Actor } from '@propsquare/shared-kernel';
import { PgAuditRecorder, type AuditDeps } from './pg-audit-recorder';

/**
 * BR-ACC-01: denied attempts are audited in their own transaction (the request itself fails).
 * The row belongs to the actor's active tenant (or is platform-level when the actor has none), and
 * records the target only by ids — never data from the other tenant.
 */
export class PgAccessDenialLog implements AccessDenialLog {
  constructor(
    private readonly pool: Pool,
    private readonly deps: AuditDeps,
  ) {}

  async recordDenied(input: Parameters<AccessDenialLog['recordDenied']>[0]): Promise<void> {
    const { actor, permission, target, meta } = input;
    await withRequestTransaction(this.pool, ctxOf(actor), async ({ client }) => {
      await new PgAuditRecorder(client, this.deps).record({
        action: 'access.denied',
        entityType: target.entityType,
        entityId: target.entityId ?? null,
        tenantId: actor.activeTenantId,
        propertyId: actor.activePropertyId,
        actorUserId: actor.userId,
        actorKind: 'user',
        meta,
        after: {
          permission,
          targetTenantId: target.tenantId,
          targetPropertyId: target.propertyId ?? null,
          sameTenant: target.tenantId === actor.activeTenantId,
        },
      });
    });
  }
}

const ctxOf = (actor: Actor) => ({ tenantId: actor.activeTenantId, userId: actor.userId });
