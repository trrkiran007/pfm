import type { EventEnvelope } from '@propsquare/contracts';
import type { InvitationLinker } from '@propsquare/application-residency';
import type { EventHandler } from '../dispatcher';

/** Consumer name recorded in the residency inbox (ADR-0006). Stable: it is part of the dedupe key. */
export const INVITATION_ACCEPTED_CONSUMER = 'residency.invitation-accepted-linker';

/** Event published by identity when an invitation is accepted (identity published events, ADR-0006). */
export const INVITATION_ACCEPTED_EVENT = 'identity.invitation.accepted.v1';

/**
 * IAM-04 retry path for the member link: a consumer invitation accepted by a user links the member created with
 * that invitation. Staff invitations carry no member and are ignored. The handler is idempotent through the
 * residency inbox; a failed link throws so that BullMQ retries and eventually dead-letters the job.
 */
export class InvitationAcceptedLinkHandler implements EventHandler {
  readonly consumer = INVITATION_ACCEPTED_CONSUMER;
  readonly eventType = INVITATION_ACCEPTED_EVENT;

  constructor(private readonly linker: InvitationLinker) {}

  async handle(event: EventEnvelope): Promise<void> {
    const userId = event.payload.userId;
    const role = event.payload.role;
    if (typeof userId !== 'string' || typeof role !== 'string')
      throw new Error(`malformed ${INVITATION_ACCEPTED_EVENT} payload for event ${event.id}`);
    if (role !== 'CONSUMER') return;
    const result = await this.linker.linkAcceptedInvitation({
      consumer: this.consumer,
      eventId: event.id,
      tenantId: event.tenantId,
      invitationId: event.aggregateId,
      userId,
      requestId: event.id,
    });
    if (!result.ok) throw new Error(`residency link failed: ${result.error.code} ${result.error.message}`);
  }
}
