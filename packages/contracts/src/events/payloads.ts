import { z } from '../zod';
import { UuidSchema } from '../common';

/**
 * Payload schemas of the cross-context events that the worker consumes (ADR-0006). Additive changes only; a breaking
 * change is a new `v<n>`. No personal data travels in these payloads: a consumer reads the contact it needs through
 * the owning context's published query, under the event's tenant.
 */

/** `residency.member.invitation-requested.v1` (M6, MEM-05, MEM-07): a member with a contact asks for a CONSUMER invitation. */
export const MemberInvitationRequestedPayloadSchema = z.object({
  memberId: UuidSchema,
  invitedByUserId: UuidSchema.nullable(),
  requestId: z.string().min(1),
});
export type MemberInvitationRequestedPayload = z.infer<typeof MemberInvitationRequestedPayloadSchema>;

/**
 * `identity.invitation.created.v1`. `correlationId` is the id the requester asked to be echoed back (the member for a
 * consumer invitation created from a residency request); staff invitations carry none.
 */
export const InvitationCreatedPayloadSchema = z.object({
  role: z.string().min(1),
  propertyIds: z.array(UuidSchema),
  correlationId: UuidSchema.nullable().optional(),
});
export type InvitationCreatedPayload = z.infer<typeof InvitationCreatedPayloadSchema>;
