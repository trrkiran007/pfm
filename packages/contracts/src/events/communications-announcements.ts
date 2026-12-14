import { UuidSchema } from '../common';
import { z } from '../zod';

/**
 * I7 slice 7 (COM-04, BR-COM-02; I7.md "Events"): the fan-out trigger Communications writes in the same transaction as the move
 * of an announcement to `sending` (send now, or the scheduled job firing it), and consumes itself. The announcement id only
 * (ADR-0008, CLAUDE.md section 10: no title, body or person). Additive only.
 */
export const ANNOUNCEMENT_SEND_REQUESTED_V1 = 'communications.announcement.send-requested.v1';

export const AnnouncementSendRequestedPayloadSchema = z.object({ announcementId: UuidSchema }).strict();
export type AnnouncementSendRequestedPayload = z.infer<typeof AnnouncementSendRequestedPayloadSchema>;

/**
 * I7 slice 7 fix pass (owner ruling R47, OQ-434): the system cancelled a due scheduled announcement at fire time (the plan used
 * up in the month it fires in, an empty audience, or more than 24 hours late). Written in the same transaction as the cancel;
 * Communications consumes it and tells the author in-app (the editors when there is no author). Ids and the reason code only
 * (no title, body or person). Additive only.
 */
export const ANNOUNCEMENT_AUTO_CANCELLED_V1 = 'communications.announcement.auto-cancelled.v1';

export const AnnouncementAutoCancelledPayloadSchema = z
  .object({
    announcementId: UuidSchema,
    cancelReason: z.enum(['plan_limit_reached', 'audience_empty', 'too_late']),
    authorUserId: UuidSchema.nullable(),
  })
  .strict();
export type AnnouncementAutoCancelledPayload = z.infer<typeof AnnouncementAutoCancelledPayloadSchema>;
