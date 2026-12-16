import { UuidSchema } from '../common';
import { z } from '../zod';

/**
 * I7 slice 6 (COM-03, BR-COM-02, BR-COM-03; I7.md "Dues reminders"): the event the dues reminder scheduler writes with each
 * reminder occurrence, in the same communications transaction (CLAUDE.md 1.11). Communications' own intake consumes it, as it
 * consumes its plan-limit event (BR-COM-06): an internal notice is a Communications event, never a
 * `communications.notification.requested.v1` (ADR-0018: requests come from producing contexts). Ids, a date, an offset and a
 * channel code only (ADR-0008, CLAUDE.md section 10). Additive only.
 */
export const DUES_REMINDER_DUE_V1 = 'communications.dues-reminder.due.v1';

/** `dues-reminder:<invoice id>:<offset>`, with `:<channel>` when the rule names some channels only. */
export const DUES_REMINDER_REQUEST_KEY_RE =
  /^dues-reminder:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:-?\d{1,2}(:(in_app|email|whatsapp))?$/;

export const DuesReminderDuePayloadSchema = z
  .object({
    /** The BR-COM-02 source key of the notice (the message's source_event_id). */
    requestKey: z.string().max(200).regex(DUES_REMINDER_REQUEST_KEY_RE),
    invoiceId: UuidSchema,
    dueDate: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/),
    offsetDays: z.number().int().min(-30).max(90),
    /** The bill-to member (the recipient). */
    memberId: UuidSchema,
    unitId: UuidSchema.nullable(),
    /** Null: every channel of the catalogue entry (the rule names them all); otherwise this channel only. */
    channel: z.enum(['in_app', 'email', 'whatsapp']).nullable(),
  })
  .strict();
export type DuesReminderDuePayload = z.infer<typeof DuesReminderDuePayloadSchema>;
