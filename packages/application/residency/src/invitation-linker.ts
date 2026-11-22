import { abortable, AppErrorCodes } from '@propsquare/application-kernel';
import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { ResidencyUnitOfWork } from './ports';
import { linkInvitedMemberTx } from './effects';

export interface InvitationLinkerDeps {
  readonly uow: ResidencyUnitOfWork;
}

export interface InvitationAcceptedLink {
  /** Inbox consumer name (ADR-0006), e.g. `residency.invitation-accepted-linker`. */
  readonly consumer: string;
  /** Id of the relayed event: the inbox key together with the consumer name. */
  readonly eventId: string;
  readonly tenantId: string;
  readonly invitationId: string;
  readonly userId: string;
  readonly requestId: string;
}

export interface InvitationLinkOutcome {
  /** True when this event was already processed (the inbox held it). */
  readonly duplicate: boolean;
  readonly memberId: string | null;
}

/**
 * Inbox consumer for `identity.invitation.accepted.v1` (ADR-0006, IAM-04): the retry path for the synchronous
 * link. The link and the inbox row share one transaction, so a redelivered event links nothing twice.
 * A failure (for example a member already linked to another user) is returned to the caller, which lets the
 * job retry and eventually dead-letter it.
 */
export class InvitationLinker {
  constructor(private readonly d: InvitationLinkerDeps) {}

  async linkAcceptedInvitation(input: InvitationAcceptedLink): Promise<Result<InvitationLinkOutcome, DomainError>> {
    const scope = { tenantId: input.tenantId, propertyId: null, userId: input.userId, tenantWide: true };
    return abortable<InvitationLinkOutcome>(() =>
      this.d.uow.run(scope, async (tx) => {
        if (await tx.inbox.seen(input.consumer, input.eventId))
          return ok<InvitationLinkOutcome>({ duplicate: true, memberId: null });
        const linked = await linkInvitedMemberTx(tx, {
          tenantId: input.tenantId,
          invitationId: input.invitationId,
          userId: input.userId,
          requestId: input.requestId,
        });
        if (!linked.ok) return linked;
        // M6: a consumer invitation whose member is not bound yet is retried, not recorded as done. The member
        // is bound to the invitation after the invitation is created, so the acceptance can overtake it.
        if (linked.value === null)
          return err(
            domainError(AppErrorCodes.NOT_FOUND, 'No member is bound to this consumer invitation yet; retry the link'),
          );
        await tx.inbox.record(input.consumer, input.eventId, input.tenantId);
        return ok<InvitationLinkOutcome>({ duplicate: false, memberId: linked.value?.memberId ?? null });
      }),
    );
  }
}
