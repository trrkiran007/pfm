import { z } from '../zod';

/**
 * I7 slice 2 (OQ-329, BR-COM-06, OQ-336, ADR-0006): the residency events Communications consumes to seed and mirror the
 * notification preferences, and the plan-limit event Communications publishes. Additive only; booleans, versions, months and
 * counts, never personal data.
 */
export const MEMBER_CREATED_V1 = 'residency.member.created.v1';
export const MEMBER_NOTIFICATION_PREFS_CHANGED_V1 = 'residency.member.notification-prefs-changed.v1';
export const PLAN_LIMIT_REACHED_V1 = 'communications.usage.plan-limit-reached.v1';

/** The I2 member flags (MEM-08). */
export const LegacyNotificationPrefsSchema = z.object({ email: z.boolean(), sms: z.boolean(), push: z.boolean() });

/** `residency.member.created.v1`: `notificationPrefs` is additive (absent on events written before I7 slice 2). */
// R14 m8: the communications consumer needs only the flags; memberNo and status are optional to it (the producer still sends them).
export const MemberCreatedPayloadSchema = z.object({
  memberNo: z.string().nullable().optional(),
  status: z.string().min(1).optional(),
  notificationPrefs: LegacyNotificationPrefsSchema.optional(),
});
export type MemberCreatedPayload = z.infer<typeof MemberCreatedPayloadSchema>;

/** `residency.member.notification-prefs-changed.v1` (OQ-329 expand step, one release). */
export const MemberNotificationPrefsChangedPayloadSchema = z.object({
  memberVersion: z.number().int().min(1),
  notificationPrefs: LegacyNotificationPrefsSchema,
  previousNotificationPrefs: LegacyNotificationPrefsSchema,
});
export type MemberNotificationPrefsChangedPayload = z.infer<typeof MemberNotificationPrefsChangedPayloadSchema>;

/** `communications.usage.plan-limit-reached.v1` (BR-COM-06): once per tenant and Asia/Kolkata month. */
export const PlanLimitReachedPayloadSchema = z
  .object({
    usageMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    limitCount: z.number().int().min(0),
    totalCount: z.number().int().min(0),
  })
  .strict();
export type PlanLimitReachedPayload = z.infer<typeof PlanLimitReachedPayloadSchema>;
