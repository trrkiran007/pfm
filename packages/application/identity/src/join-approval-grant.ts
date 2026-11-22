import { abortable } from '@propsquare/application-kernel';
import type { RoleAssignment } from '@propsquare/domain-identity';
import { ok, type Clock, type DomainError, type IdGenerator, type Result } from '@propsquare/shared-kernel';
import type { IdentityUnitOfWork } from './ports';

/** Inbox consumer name (ADR-0006): part of the dedupe key, stable. */
export const JOIN_APPROVAL_GRANT_CONSUMER = 'identity.join-approval-grant';

export interface JoinApprovalGrantInput {
  /** Id of the relayed `residency.join-request.approved.v1` event: the inbox key with the consumer name. */
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly userId: string;
  /** The staff user who approved the request, when the event carries one. */
  readonly approvedByUserId: string | null;
  readonly requestId: string;
}

export interface JoinApprovalGrantDeps {
  readonly uow: IdentityUnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/**
 * B1 / IAM-04 (ADR-0006): the CONSUMER grant of an approved join request. Runs as an inbox consumer of the
 * residency outbox, so the grant and its inbox row share one transaction and a redelivered event grants nothing
 * twice. An existing CONSUMER grant in the property is left unchanged.
 */
export class JoinApprovalGrant {
  constructor(private readonly d: JoinApprovalGrantDeps) {}

  grant(input: JoinApprovalGrantInput): Promise<Result<{ created: boolean; duplicate: boolean }, DomainError>> {
    return abortable<{ created: boolean; duplicate: boolean }>(() =>
      this.d.uow.run({ tenantId: input.tenantId, userId: input.approvedByUserId ?? input.userId }, async (tx) => {
        if (await tx.inbox.seen(JOIN_APPROVAL_GRANT_CONSUMER, input.eventId))
          return ok({ created: false, duplicate: true });
        const have = await tx.assignments.listActiveForUserInTenant(input.userId, input.tenantId);
        let created = false;
        if (!have.some((a) => a.role === 'CONSUMER' && a.propertyId === input.propertyId)) {
          const assignment: RoleAssignment = {
            id: this.d.ids.next(),
            tenantId: input.tenantId,
            userId: input.userId,
            role: 'CONSUMER',
            propertyId: input.propertyId,
            status: 'active',
            grantedBy: input.approvedByUserId,
          };
          await tx.assignments.insert(assignment);
          await tx.audit.record({
            action: 'identity.role-assignment.created',
            entityType: 'role_assignment',
            entityId: assignment.id,
            tenantId: input.tenantId,
            propertyId: input.propertyId,
            actorUserId: input.approvedByUserId,
            actorKind: input.approvedByUserId ? 'user' : 'system',
            meta: { requestId: input.requestId, ip: null, userAgent: null },
            after: { role: 'CONSUMER', userId: input.userId, propertyId: input.propertyId, via: 'join-approval' },
          });
          created = true;
        }
        await tx.inbox.record(JOIN_APPROVAL_GRANT_CONSUMER, input.eventId, input.tenantId);
        return ok({ created, duplicate: false });
      }),
    );
  }
}
