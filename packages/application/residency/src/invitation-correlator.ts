import type { ResidencyUnitOfWork } from './ports';

export interface MemberInvitationCorrelationInput {
  /** Inbox consumer name (ADR-0006), e.g. `residency.invitation-created-linker`. */
  readonly consumer: string;
  /** Id of the relayed `identity.invitation.created.v1` event: the inbox key together with the consumer name. */
  readonly eventId: string;
  readonly tenantId: string;
  readonly memberId: string;
  readonly invitationId: string;
}

export interface MemberInvitationCorrelationOutcome {
  /** True when this event was already processed (the inbox held it). */
  readonly duplicate: boolean;
  /** True when this call set the member's invitation id (false when it was already set). */
  readonly linked: boolean;
}

/**
 * M6 / IAM-04 (ADR-0006): the invitation id comes back to residency as an event, so the member and the invitation
 * are correlated without a synchronous call. The invitation id is set once; the link on acceptance (the linker)
 * finds the member through it.
 */
export class MemberInvitationCorrelator {
  constructor(private readonly d: { uow: ResidencyUnitOfWork }) {}

  correlate(input: MemberInvitationCorrelationInput): Promise<MemberInvitationCorrelationOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: null, userId: null, tenantWide: true };
    return this.d.uow.run(scope, async (tx) => {
      if (await tx.inbox.seen(input.consumer, input.eventId)) return { duplicate: true, linked: false };
      const linked = await tx.members.setInvitation(input.memberId, input.invitationId);
      await tx.inbox.record(input.consumer, input.eventId, input.tenantId);
      return { duplicate: false, linked };
    });
  }
}
