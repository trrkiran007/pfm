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
