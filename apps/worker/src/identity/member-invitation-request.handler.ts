import { MEMBER_INVITATION_REQUEST_CONSUMER, type MemberInvitationRequest } from '@propsquare/application-identity';
import { MemberInvitationRequestedPayloadSchema, type EventEnvelope } from '@propsquare/contracts';
import type { EventHandler } from '../dispatcher';

/** Event published by residency when a member with a contact asks for a CONSUMER invitation (M6, MEM-05, MEM-07). */
export const MEMBER_INVITATION_REQUESTED_EVENT = 'residency.member.invitation-requested.v1';

/**
 * M6 / IAM-04: creates and sends the CONSUMER invitation of a residency member. Idempotent through the identity inbox
 * and the invitation's source event; a failed send throws so that BullMQ retries and eventually dead-letters the job.
 */
export class MemberInvitationRequestHandler implements EventHandler {
  readonly consumer = MEMBER_INVITATION_REQUEST_CONSUMER;
  readonly eventType = MEMBER_INVITATION_REQUESTED_EVENT;

  constructor(private readonly requests: MemberInvitationRequest) {}

  async handle(event: EventEnvelope): Promise<void> {
    const parsed = MemberInvitationRequestedPayloadSchema.safeParse(event.payload);
    if (!parsed.success)
      throw new Error(`malformed ${MEMBER_INVITATION_REQUESTED_EVENT} payload for event ${event.id}`);
    if (event.propertyId === null)
      throw new Error(`${MEMBER_INVITATION_REQUESTED_EVENT} without a property: ${event.id}`);
    await this.requests.request({
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      memberId: parsed.data.memberId,
      invitedByUserId: parsed.data.invitedByUserId,
      requestId: parsed.data.requestId,
    });
  }
}
