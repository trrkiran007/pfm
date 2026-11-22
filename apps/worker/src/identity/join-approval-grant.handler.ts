import type { EventEnvelope } from '@propsquare/contracts';
import type { JoinApprovalGrant } from '@propsquare/application-identity';
import type { EventHandler } from '../dispatcher';

/** Consumer name recorded in the identity inbox (ADR-0006). Stable: it is part of the dedupe key. */
export const JOIN_APPROVAL_GRANT_CONSUMER = 'identity.join-approval-grant';
/** Event published by residency when a join request is approved (B1, IAM-04). */
export const JOIN_REQUEST_APPROVED_EVENT = 'residency.join-request.approved.v1';

/**
 * B1 / IAM-04: grants CONSUMER in the property of an approved join request. Idempotent through the identity inbox;
 * a failed grant throws so that BullMQ retries and eventually dead-letters the job.
 */
export class JoinApprovalGrantHandler implements EventHandler {
  readonly consumer = JOIN_APPROVAL_GRANT_CONSUMER;
  readonly eventType = JOIN_REQUEST_APPROVED_EVENT;

  constructor(private readonly grant: JoinApprovalGrant) {}

  async handle(event: EventEnvelope): Promise<void> {
    const userId = event.payload.userId;
    const approvedBy = event.payload.approvedByUserId;
    if (typeof userId !== 'string' || (approvedBy !== undefined && typeof approvedBy !== 'string'))
      throw new Error(`malformed ${JOIN_REQUEST_APPROVED_EVENT} payload for event ${event.id}`);
    if (event.propertyId === null) throw new Error(`${JOIN_REQUEST_APPROVED_EVENT} without a property: ${event.id}`);
    const result = await this.grant.grant({
      eventId: event.id,
      tenantId: event.tenantId,
      propertyId: event.propertyId,
      userId,
      approvedByUserId: (approvedBy as string | undefined) ?? null,
      requestId: event.id,
    });
    if (!result.ok) throw new Error(`join approval grant failed: ${result.error.code} ${result.error.message}`);
  }
}
