import type { MemberInvitationCorrelator } from '@propsquare/application-residency';
import { InvitationCreatedPayloadSchema, type EventEnvelope } from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';

/** Consumer name recorded in the residency inbox (ADR-0006). Stable: it is part of the dedupe key. */
export const INVITATION_CREATED_CONSUMER = 'residency.invitation-created-linker';

/** Event published by identity when an invitation is created (identity published events, ADR-0006). */
export const INVITATION_CREATED_EVENT = 'identity.invitation.created.v1';

/**
 * M6 / IAM-04: sets the invitation id on the residency member that requested a CONSUMER invitation, so that the
 * acceptance links that member. Staff invitations carry no correlation and are ignored.
 */
export class InvitationCreatedCorrelationHandler implements EventHandler {
  readonly consumer = INVITATION_CREATED_CONSUMER;
  readonly eventType = INVITATION_CREATED_EVENT;

  constructor(private readonly correlator: MemberInvitationCorrelator) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = InvitationCreatedPayloadSchema.safeParse(event.payload);
    if (!parsed.success) throw new Error(`malformed ${INVITATION_CREATED_EVENT} payload for event ${event.id}`);
    const memberId = parsed.data.correlationId;
    if (!memberId || parsed.data.role !== 'CONSUMER') return;
    await this.correlator.correlate({
      consumer: this.consumer,
      eventId: event.id,
      tenantId: event.tenantId,
      memberId,
      invitationId: event.aggregateId,
    });
  }
}
