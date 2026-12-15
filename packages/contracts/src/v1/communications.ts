import { UuidSchema, UuidV7Schema } from '../common';
import { NOTIFICATION_TEMPLATE_KEY_RE } from '../events/communications';
import { z } from '../zod';
import { ReadParamsSchema, VersionSchema } from './shared';

/**
 * I7 slice 1 (COM-05, COM-08, COM-15, OQ-334, OQ-338): notification templates and the platform's WhatsApp template mappings.
 * Transport shape only: the merge-field allowlist of each key is a rule of the domain (400 TEMPLATE_MERGE_FIELD_UNKNOWN, owner
 * ruling R11 / OQ-353); a malformed placeholder is 400 VALIDATION_FAILED from the use case.
 */
export const TemplateChannelSchema = z.enum(['in_app', 'email', 'whatsapp']).openapi('TemplateChannel');
export const WhatsAppApprovalStatusSchema = z
  .enum(['pending', 'approved', 'rejected', 'paused'])
  .openapi('WhatsAppApprovalStatus');
const TemplateKeySchema = z
  .string()
  .max(100)
  .regex(NOTIFICATION_TEMPLATE_KEY_RE, 'must be a lower-case dotted template key');
const IsoInstant = z.string().datetime({ offset: true });

/** One line, 1 to 200 characters (email subject, in-app title). */
const SubjectSchema = z
  .string()
  .min(1)
  .max(200)
  .refine((s) => !/[\r\n]/.test(s), 'must be one line');
/** 1 to 5,000 characters (in-app bodies are limited to 1,000 by the use case). */
const BodySchema = z.string().min(1).max(5000);

export const NotificationTemplateParams = z.object({ propertyId: UuidV7Schema, templateId: UuidV7Schema });

/** m6 / API-08: both template lists are bounded; one page holds the whole list by default. */
const PageLimit = z.coerce.number().int().min(1).max(200).default(200);
const PageCursor = z
  .string()
  .min(1)
  .max(1024)
  .optional()
  .openapi({ description: 'The `nextCursor` of the previous page.' });
const PageInfoSchema = z.object({ nextCursor: z.string().nullable(), hasNextPage: z.boolean() });

export const NotificationTemplateListQuery = ReadParamsSchema.extend({
  templateKey: TemplateKeySchema.optional(),
  channel: TemplateChannelSchema.optional(),
  limit: PageLimit,
  cursor: PageCursor,
}).openapi('NotificationTemplateListQuery');

export const WhatsAppTemplateMappingListQuery = ReadParamsSchema.extend({
  limit: PageLimit,
  cursor: PageCursor,
}).openapi('WhatsAppTemplateMappingListQuery');

export const WhatsAppChoiceSchema = z
  .object({
    id: UuidV7Schema,
    providerTemplateName: z.string(),
    language: z.string(),
    variables: z.array(z.string()),
    bodyPreview: z.string(),
  })
  .openapi('WhatsAppTemplateChoice');

export const TemplateWhatsAppSchema = z
  .object({
    mappingId: UuidV7Schema.nullable(),
    providerTemplateName: z.string().nullable(),
    language: z.string().nullable(),
    variables: z.array(z.string()),
    bodyPreview: z.string().nullable(),
    approvalStatus: WhatsAppApprovalStatusSchema.nullable(),
    usable: z.boolean().openapi({ description: 'OQ-334: only an approved mapping is ever sent.' }),
    choices: z.array(WhatsAppChoiceSchema),
  })
  .openapi('NotificationTemplateWhatsApp');

export const NotificationTemplateSchema = z
  .object({
    id: UuidV7Schema,
    templateKey: z.string(),
    notificationType: z.string().nullable(),
    channel: TemplateChannelSchema,
    language: z.string(),
    source: z.enum(['platform', 'property']),
    subject: z.string().nullable(),
    body: z.string().nullable(),
    mergeFields: z.array(z.string()),
    version: z.number().int().min(1),
    updatedAt: IsoInstant,
    whatsapp: TemplateWhatsAppSchema.nullable(),
  })
  .openapi('NotificationTemplate', {
    description: 'API-08: `fields` keeps only the named top-level fields (`id` always).',
  });

export const NotificationTemplatesResponse = z
  .object({
    items: z.array(NotificationTemplateSchema),
    pageInfo: PageInfoSchema.openapi({
      description: 'A bounded list (one item per offered key, channel and language), paged by `limit` and `cursor`.',
    }),
  })
  .openapi('NotificationTemplates');

export const UpdateNotificationTemplateBody = z
  .object({
    version: VersionSchema,
    subject: SubjectSchema.optional(),
    body: BodySchema.optional(),
    whatsappTemplateId: UuidV7Schema.optional(),
  })
  .strict()
  .refine((b) => b.subject !== undefined || b.body !== undefined || b.whatsappTemplateId !== undefined, {
    message: 'name a subject, a body or a whatsappTemplateId',
    path: ['body'],
  })
  .openapi('UpdateNotificationTemplate');

export const ResetNotificationTemplateBody = z
  .object({ version: VersionSchema })
  .strict()
  .openapi('ResetNotificationTemplate');

export const PreviewNotificationTemplateBody = z
  .object({
    subject: SubjectSchema.optional(),
    body: BodySchema.optional(),
    whatsappTemplateId: UuidV7Schema.optional(),
  })
  .strict()
  .openapi('PreviewNotificationTemplate');

export const RenderedTemplateSchema = z
  .discriminatedUnion('channel', [
    z.object({ channel: z.literal('email'), subject: z.string(), text: z.string(), html: z.string() }),
    z.object({ channel: z.literal('in_app'), title: z.string(), body: z.string() }),
    z.object({
      channel: z.literal('whatsapp'),
      providerTemplateName: z.string(),
      language: z.string(),
      variables: z.array(z.string()),
      preview: z.string(),
    }),
  ])
  .openapi('RenderedTemplate');

export const NotificationTemplatePreviewSchema = z
  .object({
    templateId: UuidV7Schema,
    templateKey: z.string(),
    channel: TemplateChannelSchema,
    rendered: RenderedTemplateSchema,
  })
  .openapi('NotificationTemplatePreview');

export const TemplateTestSendResultSchema = z
  .object({
    templateId: UuidV7Schema,
    templateKey: z.string(),
    channel: TemplateChannelSchema,
    sentTo: z.string().openapi({ description: "The caller's own verified contact, masked." }),
    sentAt: IsoInstant,
  })
  .openapi('NotificationTemplateTestSend');

export const WhatsAppTemplateMappingSchema = z
  .object({
    id: UuidV7Schema,
    templateKey: z.string(),
    provider: z.string(),
    providerTemplateName: z.string(),
    language: z.string(),
    variables: z.array(z.string()),
    bodyPreview: z.string(),
    approvalStatus: WhatsAppApprovalStatusSchema,
    statusSyncedAt: IsoInstant.nullable(),
    version: z.number().int().min(1),
    updatedAt: IsoInstant,
  })
  .openapi('WhatsAppTemplateMapping');

export const WhatsAppTemplateMappingsResponse = z
  .object({ items: z.array(WhatsAppTemplateMappingSchema), pageInfo: PageInfoSchema })
  .openapi('WhatsAppTemplateMappings');

export const WhatsAppTemplateSyncResponse = z
  .object({ changed: z.number().int().min(0), items: z.array(WhatsAppTemplateMappingSchema) })
  .openapi('WhatsAppTemplateSync');

// ---------------------------------------------------------------- I7 slice 2 ----------------------------------------------------

/**
 * I7 slice 2 (COM-06, OQ-324, OQ-330): the caller's own notification preferences. The floor (in-app of a financial notice stays
 * on, 422 FINANCIAL_NOTICE_CHANNEL_REQUIRED) and the consent rule (WhatsApp on only with a grant in the same request, 422
 * WHATSAPP_CONSENT_REQUIRED) are rules of the domain; the transport checks shapes.
 */
const NotificationTypeNameSchema = z
  .string()
  .max(50)
  .regex(/^[a-z][a-z_]*$/, 'must be a lower-case notification type');
const PreferenceVersionSchema = z.number().int().min(0).max(2_147_483_647);

export const NotificationCategorySchema = z
  .enum(['transactional', 'financial', 'announcement', 'staff'])
  .openapi('NotificationCategory');

export const NotificationPreferenceEntrySchema = z
  .object({
    type: z.string(),
    category: NotificationCategorySchema,
    channel: TemplateChannelSchema,
    enabled: z.boolean(),
    locked: z.boolean().openapi({ description: 'In-app of a financial notice cannot be turned off (COM-06, OQ-324).' }),
  })
  .openapi('NotificationPreferenceEntry');

export const NotificationPreferencesSchema = z
  .object({
    recipient: z.object({ kind: z.enum(['member', 'user']), propertyId: UuidV7Schema.nullable() }),
    entries: z.array(NotificationPreferenceEntrySchema),
    whatsappConsent: z.object({ granted: z.boolean(), at: IsoInstant.nullable() }),
    version: z.number().int().min(0),
    updatedAt: IsoInstant.nullable(),
  })
  .openapi('NotificationPreferences');

export const UpdateNotificationPreferencesBody = z
  .object({
    version: PreferenceVersionSchema,
    changes: z
      .array(
        z.object({ type: NotificationTypeNameSchema, channel: TemplateChannelSchema, enabled: z.boolean() }).strict(),
      )
      .max(100),
    whatsappConsent: z.enum(['grant', 'revoke']).optional(),
  })
  .strict()
  .refine((b) => b.changes.length > 0 || b.whatsappConsent !== undefined, {
    message: 'give at least one change or a WhatsApp consent action',
    path: ['changes'],
  })
  .openapi('UpdateNotificationPreferences');

/**
 * COM-09 (I7 slice 8, P1 behind the flag com.quiet_hours): the property's quiet hours. Transport shape only: the HH:MM rule
 * (00:00 to 23:59) and start <> end are the domain's (400 VALIDATION_FAILED), one definition of each invariant. O1: the
 * component has its own description; each property that uses it describes its own presence.
 */
export const QuietHoursSchema = z
  .object({
    enabled: z.boolean(),
    start: z.string().max(5).openapi({
      description: 'Start of the window, HH:MM on the property wall clock (00:00 to 23:59), inclusive.',
      example: '22:00',
    }),
    end: z.string().max(5).openapi({
      description:
        'End of the window, HH:MM on the property wall clock, exclusive; before the start means the window crosses midnight. Not equal to the start.',
      example: '07:00',
    }),
  })
  .strict()
  .openapi('QuietHours', {
    description:
      "COM-09: the property's quiet hours: external notices (not in-app) raised inside the window are held until it ends, except payment confirmations, the OTP and the invitation.",
  });

export const CommunicationSettingsSchema = z
  .object({
    propertyId: UuidV7Schema,
    enabledChannels: z.array(TemplateChannelSchema),
    planChannels: z.array(z.string()),
    version: z.number().int().min(0),
    updatedAt: IsoInstant.nullable(),
    quietHours: QuietHoursSchema.optional().openapi({
      description:
        'COM-09: present only while the flag com.quiet_hours is on for the tenant (the default 22:00 to 07:00, off, until set).',
    }),
  })
  .openapi('CommunicationSettings');

export const UpdateCommunicationSettingsBody = z
  .object({
    version: PreferenceVersionSchema,
    enabledChannels: z.array(TemplateChannelSchema).min(1).max(3),
    quietHours: QuietHoursSchema.optional().openapi({
      description:
        'COM-09: replaces the quiet hours (flag com.quiet_hours on only; otherwise 404 FEATURE_DISABLED). Omitted: kept.',
    }),
  })
  .strict()
  .openapi('UpdateCommunicationSettings');

/** BR-COM-06 / OQ-336: the tenant's notification volume of one Asia/Kolkata month. */
export const NotificationUsageQuery = ReadParamsSchema.extend({
  usageMonth: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be YYYY-MM')
    .optional(),
});

export const NotificationUsageSchema = z
  .object({
    usageMonth: z.string(),
    timeZone: z.string(),
    limit: z.number().int().nullable(),
    total: z.number().int().min(0),
    percent: z.number().int().min(0).nullable(),
    quotaExhausted: z.boolean(),
    byChannel: z.array(z.object({ channel: z.string(), count: z.number().int().min(0) })),
    alertedAt: IsoInstant.nullable(),
  })
  .openapi('NotificationUsage');

// ---------------------------------------------------------------- I7 slice 3 ----------------------------------------------------

/** I7 slice 3 (COM-01, COM-07, API-08): the in-app centre and the delivery log page by cursor (1 to 200, default 50). */
const DeliveryPageLimit = z.coerce.number().int().min(1).max(200).default(50);
const NotificationTypeFilter = z
  .string()
  .max(50)
  .regex(/^[a-z][a-z_]*$/, 'must be a lower-case notification type');

export const InAppNotificationListQuery = ReadParamsSchema.extend({
  limit: DeliveryPageLimit,
  cursor: PageCursor,
}).openapi('InAppNotificationListQuery');

/** COM-01: one in-app item of the caller, rendered on read from the template revision it was written with. */
export const InAppNotificationSchema = z
  .object({
    id: UuidV7Schema,
    templateKey: z.string(),
    notificationType: z.string().nullable(),
    propertyId: UuidV7Schema.nullable(),
    unitId: z.string().uuid().nullable(),
    title: z.string().nullable().openapi({
      description: 'Null when the notice cannot be rendered now (a fact it names is no longer available).',
    }),
    body: z.string().nullable(),
    readAt: IsoInstant.nullable(),
    createdAt: IsoInstant,
  })
  .openapi('InAppNotification');

export const InAppNotificationsResponse = z
  .object({ items: z.array(InAppNotificationSchema), pageInfo: PageInfoSchema })
  .openapi('InAppNotifications');

export const UnreadNotificationCountSchema = z
  .object({ count: z.number().int().min(0) })
  .openapi('UnreadNotificationCount');

export const MarkAllNotificationsReadSchema = z
  .object({ updated: z.number().int().min(0) })
  .openapi('MarkAllNotificationsRead');

export const InAppNotificationParams = z.object({ itemId: UuidV7Schema });

export const MessageStatusSchema = z
  .enum(['queued', 'sent', 'delivered', 'read', 'failed', 'cancelled'])
  .openapi('MessageStatus');
const ExternalChannelSchema = z.enum(['email', 'whatsapp']);

/** COM-07: the property's delivery log, filtered by status, channel, type, member, unit and a period (`from` inclusive). */
export const MessageListQuery = ReadParamsSchema.extend({
  status: MessageStatusSchema.optional(),
  channel: ExternalChannelSchema.optional(),
  notificationType: NotificationTypeFilter.optional(),
  memberId: z.string().uuid().optional(),
  unitId: z.string().uuid().optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  limit: DeliveryPageLimit,
  cursor: PageCursor,
}).openapi('MessageListQuery');

export const MessageParams = z.object({ propertyId: UuidV7Schema, messageId: UuidV7Schema });

export const MessageEventSchema = z
  .object({
    fromStatus: MessageStatusSchema.nullable(),
    toStatus: MessageStatusSchema,
    code: z.string().nullable(),
    at: IsoInstant,
  })
  .openapi('MessageEvent');

/** COM-07: one message: the masked destination of the accepted attempt and codes only; never an address, number or text. */
export const MessageSchema = z
  .object({
    id: UuidV7Schema,
    notificationId: UuidV7Schema,
    propertyId: UuidV7Schema.nullable(),
    channel: z.enum(['email', 'whatsapp', 'sms', 'push']),
    templateKey: z.string(),
    notificationType: z.string().nullable(),
    recipient: z.object({ kind: z.enum(['member', 'user']), id: z.string().uuid() }),
    unitId: z.string().uuid().nullable(),
    status: MessageStatusSchema,
    attempts: z.number().int().min(0),
    maskedDestination: z.string().nullable(),
    providerMessageId: z.string().nullable(),
    failureCode: z.string().nullable(),
    notBefore: IsoInstant.nullable(),
    createdAt: IsoInstant,
    updatedAt: IsoInstant,
    events: z
      .array(MessageEventSchema)
      .optional()
      .openapi({ description: 'The status history, on the single-message read only.' }),
  })
  .openapi('Message');

export const MessagesResponse = z
  .object({ items: z.array(MessageSchema), pageInfo: PageInfoSchema })
  .openapi('Messages');

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-333): the provider status webhook. Unauthenticated: the signature over the
 * exact bytes is the only proof, so the body is documented loosely and read raw by the server. `touchbaze` and `ses` are served
 * when configured; any other provider is 404.
 */
export const MESSAGING_WEBHOOK_PROVIDERS = ['touchbaze', 'ses'] as const;
export const MessagingWebhookParams = z.object({
  provider: z.string().min(1).max(64).openapi({
    description: 'touchbaze or ses; any other value (or a provider not configured here) is 404.',
    example: 'ses',
  }),
});
export const MessagingWebhookBody = z.object({}).passthrough().openapi('MessagingWebhookBody', {
  description:
    'The provider’s callback as sent (Touchbaze: a status event or { events: [...] }; SES: the SNS message, any content type). Verified against its signature before it is read.',
});
export const MessagingWebhookReceipt = z
  .object({ received: z.number().int().min(0) })
  .strict()
  .openapi('MessagingWebhookReceipt', {
    description: 'How many status callbacks the delivery carried (0 for an SNS subscription).',
  });
export const TOUCHBAZE_WEBHOOK_SIGNATURE_HEADER = 'x-touchbaze-signature';
export const SNS_MESSAGE_TYPE_HEADER = 'x-amz-sns-message-type';
export const MessagingWebhookHeaders = {
  [TOUCHBAZE_WEBHOOK_SIGNATURE_HEADER]: z.string().optional().openapi({
    description:
      'Touchbaze: `sha256=<hex>` (or the bare hex) HMAC of the exact body under the configured secret; the header name and the algorithm are configurable. Missing or wrong: 401 MESSAGING_WEBHOOK_SIGNATURE_INVALID.',
  }),
  [SNS_MESSAGE_TYPE_HEADER]: z.string().optional().openapi({
    description:
      'SES through SNS: informational only; the signed Type field of the body decides (SignatureVersion 1 or 2, signing certificate only from https://sns.<region>.amazonaws.com).',
  }),
};

// ---------------------------------------------------------------- I7 slice 6: the dues reminder schedule (COM-03) ------------

/** COM-03: one property's dues reminder schedule, or the stored BRD default (`scope: platform`). */
export const NotificationRuleSchema = z
  .object({
    id: UuidV7Schema,
    kind: z.enum(['dues_reminder']),
    scope: z.enum(['platform', 'property']).openapi({
      description:
        '`platform`: the stored BRD default (changing it stores the property’s own rule); `property`: the property’s own.',
    }),
    propertyId: UuidV7Schema.nullable(),
    offsetsDays: z.array(z.number().int()).openapi({
      description: 'Days relative to the due date (negative: before), e.g. -3, 0, 3, 7, 15.',
    }),
    sendTime: z.string().openapi({
      description: 'Local time in the property timezone, HH:mm on the 5-minute grid of the scheduler (00:00 to 23:55).',
      example: '10:00',
    }),
    channels: z.array(TemplateChannelSchema),
    enabled: z.boolean(),
    version: z.number().int().min(1),
    updatedAt: IsoInstant,
  })
  .openapi('NotificationRule');

/** COM-03: the new schedule; offsets unique (checked by the domain, 400 VALIDATION_FAILED), each within -30..90, one to ten. */
export const UpdateNotificationRuleBody = z
  .object({
    version: z.number().int().min(1).max(2_147_483_647),
    offsetsDays: z.array(z.number().int().min(-30).max(90)).min(1).max(10),
    // R40 / OQ-405: the scheduler ticks every 5 minutes; a time no tick reaches is refused (00:00..23:55).
    sendTime: z.string().regex(/^([01]\d|2[0-3]):[0-5][05]$/, 'must be HH:mm on a 5-minute step, from 00:00 to 23:55'),
    channels: z.array(TemplateChannelSchema).min(1).max(3),
    enabled: z.boolean(),
  })
  .strict()
  .openapi('UpdateNotificationRule');

/** R42 / OQ-400 (API-08): the rule list is bounded (one effective rule per kind); `limit` and `cursor` page it. */
export const NotificationRuleListQuery = ReadParamsSchema.extend({
  limit: PageLimit,
  cursor: PageCursor,
})
  .strict()
  .openapi('NotificationRuleListQuery');

/** R42 / OQ-400: the effective rule of each kind for the property, and the platform default's id (for a reset or a first PUT). */
export const NotificationRulesResponse = z
  .object({
    items: z.array(NotificationRuleSchema),
    defaultId: UuidV7Schema.nullable().openapi({
      description: 'The stored platform default of the dues reminder schedule (the rule a reset falls back to).',
    }),
    pageInfo: PageInfoSchema,
  })
  .openapi('NotificationRules');

/** R42 / OQ-400: the reset of the property's own rule, at the version read. */
export const ResetNotificationRuleBody = z.object({ version: VersionSchema }).strict().openapi('ResetNotificationRule');

// ---------------------------------------------------------------- I7 slice 7: announcements (COM-04) -----------------------

/**
 * COM-04 / OQ-327: the audience, exactly one kind. Structure nodes include their descendants and every list is resolved when
 * sending starts; defaulters are at least `minDaysOverdue` days overdue (default 1, BR-BIL-06). Transport shape only: the domain
 * de-duplicates and sorts the lists and answers 400 VALIDATION_FAILED on any other rule.
 */
const AudienceIdList = (max: number) => z.array(UuidSchema).min(1).max(max);
export const AnnouncementAudienceSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('property') }).strict(),
    z.object({ kind: z.literal('structure_nodes'), structureNodeIds: AudienceIdList(100) }).strict(),
    z.object({ kind: z.literal('unit_types'), unitTypeIds: AudienceIdList(50) }).strict(),
    z
      .object({
        kind: z.literal('occupancy_types'),
        occupancyTypes: z
          .array(z.enum(['owner', 'tenant_occupant', 'family', 'lessee']))
          .min(1)
          .max(4),
      })
      .strict(),
    z
      .object({
        kind: z.literal('defaulters'),
        minDaysOverdue: z.number().int().min(1).max(365).optional().openapi({ description: 'Default 1 (BR-BIL-06).' }),
      })
      .strict(),
    z.object({ kind: z.literal('members'), memberIds: AudienceIdList(1000) }).strict(),
  ])
  .openapi('AnnouncementAudience', {
    description:
      'One kind per announcement: the whole property, structure nodes (with their descendants), unit types, occupancy types, defaulters at least N days overdue, or a member list. Resolved when sending starts; archived members and other properties’ members never receive it.',
  });
const AnnouncementTitle = z
  .string()
  .min(1)
  .max(150)
  .refine((s) => !/[\r\n]/.test(s), 'must be one line');
const AnnouncementBodyText = z.string().min(1).max(5000);
const AnnouncementChannels = z.array(TemplateChannelSchema).min(1).max(3);
export const AnnouncementStatusSchema = z
  .enum(['draft', 'scheduled', 'sending', 'sent', 'cancelled'])
  .openapi('AnnouncementStatus');
export const AnnouncementContentTypeSchema = z
  .enum(['application/pdf', 'image/png', 'image/jpeg'])
  .openapi('AnnouncementAttachmentContentType');

export const AnnouncementParams = z.object({ propertyId: UuidV7Schema, announcementId: UuidV7Schema });
export const AnnouncementAttachmentParams = AnnouncementParams.extend({ attachmentId: UuidV7Schema });
export const MyAnnouncementParams = z.object({ announcementId: UuidV7Schema });

/** COM-04: a draft (staff with announcement create: tenant admin, property manager, accountant and front desk, OQ-338). */
export const CreateAnnouncementBody = z
  .object({
    title: AnnouncementTitle,
    body: AnnouncementBodyText,
    audience: AnnouncementAudienceSchema,
    channels: AnnouncementChannels,
  })
  .strict()
  .openapi('CreateAnnouncement');

/** COM-04: a change to a draft or a scheduled announcement at the version read; at least one field (R49, OQ-437). */
export const UpdateAnnouncementBody = z
  .object({
    version: VersionSchema,
    title: AnnouncementTitle.optional(),
    body: AnnouncementBodyText.optional(),
    audience: AnnouncementAudienceSchema.optional(),
    channels: AnnouncementChannels.optional(),
    scheduledAt: IsoInstant.optional().openapi({
      description:
        'A scheduled announcement only (a draft is scheduled by the send): its new instant, in the future and at most 90 days ahead.',
    }),
  })
  .strict()
  .refine(
    (b) =>
      b.title !== undefined ||
      b.body !== undefined ||
      b.audience !== undefined ||
      b.channels !== undefined ||
      b.scheduledAt !== undefined,
    { message: 'must change at least one of title, body, audience, channels or scheduledAt' },
  )
  .openapi('UpdateAnnouncement');

/** COM-04 / OQ-335: send now (no `scheduledAt`, or null) or at a future instant at most 90 days ahead. */
export const SendAnnouncementBody = z
  .object({
    version: VersionSchema,
    scheduledAt: IsoInstant.nullable().optional().openapi({
      description: 'Omitted or null: send now. An instant in the future, at most 90 days ahead: schedule.',
    }),
  })
  .strict()
  .openapi('SendAnnouncement');

export const CancelAnnouncementBody = z.object({ version: VersionSchema }).strict().openapi('CancelAnnouncement');

/** OQ-326 / API-07: one file of at most 5 MB, PDF, PNG or JPEG; at most three per announcement. */
export const AnnouncementAttachmentUploadBody = z
  .object({
    fileName: z
      .string()
      .min(1)
      .max(120)
      .refine((s) => !/[\\/\r\n]/.test(s), 'must be a plain file name'),
    contentType: AnnouncementContentTypeSchema,
    sizeBytes: z
      .number()
      .int()
      .min(1)
      .max(5 * 1024 * 1024),
  })
  .strict()
  .openapi('AnnouncementAttachmentUploadRequest');

export const AnnouncementAttachmentUploadView = z
  .object({
    attachmentId: UuidV7Schema,
    key: z.string().openapi({
      description:
        'The pending object key `announcements-pending/...`, built from UUIDs only (never a number or a name); the confirm copies the checked object to its final key.',
    }),
    url: z.string(),
    fields: z.record(z.string()),
    expiresAt: IsoInstant,
    maxBytes: z.number().int(),
  })
  .openapi('AnnouncementAttachmentUpload');

export const AnnouncementAttachmentSchema = z
  .object({
    id: UuidV7Schema,
    fileName: z.string(),
    contentType: AnnouncementContentTypeSchema,
    sizeBytes: z.number().int(),
    downloadUrl: z.string().nullable().openapi({
      description: 'API-07: a short-lived signed link on reads of one announcement; null in lists and writes.',
    }),
  })
  .openapi('AnnouncementAttachment');

export const AnnouncementSchema = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    title: z.string(),
    body: z.string(),
    audience: AnnouncementAudienceSchema,
    channels: z.array(TemplateChannelSchema),
    status: AnnouncementStatusSchema,
    scheduledAt: IsoInstant.nullable(),
    sendStartedAt: IsoInstant.nullable(),
    sentAt: IsoInstant.nullable(),
    cancelledAt: IsoInstant.nullable(),
    recipientCount: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Set once the recipients are resolved when sending starts.' }),
    cancelReason: z.enum(['plan_limit_reached', 'audience_empty', 'too_late']).nullable().openapi({
      description:
        'R47: why the system cancelled a scheduled announcement when it fell due (the plan used up in that month, an empty audience, or more than 24 hours late); null otherwise.',
    }),
    attachments: z.array(AnnouncementAttachmentSchema),
    createdAt: IsoInstant,
    updatedAt: IsoInstant,
    version: z.number().int().min(1),
  })
  .openapi('Announcement');

/** API-08: cursor-paged, newest first; `status` filters. */
export const AnnouncementListQuery = ReadParamsSchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: UuidV7Schema.optional().openapi({ description: 'The `nextCursor` of the previous page.' }),
  status: AnnouncementStatusSchema.optional(),
})
  .strict()
  .openapi('AnnouncementListQuery');
export const AnnouncementsResponse = z
  .object({ items: z.array(AnnouncementSchema), pageInfo: PageInfoSchema })
  .openapi('Announcements');

/** BR-COM-05 / COM-06: how many recipients and, per channel, how many the policy reaches. Counts only, never a person. */
export const AnnouncementAudienceCountsSchema = z
  .object({
    recipients: z.number().int().min(0),
    channels: z.object({
      in_app: z.number().int().min(0),
      email: z.number().int().min(0),
      whatsapp: z.number().int().min(0),
    }),
  })
  .openapi('AnnouncementAudienceCounts');

/** COM-04 /me: what a recipient sees (never the audience, the channels, the counts or the state). */
export const MyAnnouncementSchema = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    title: z.string(),
    body: z.string(),
    publishedAt: IsoInstant.nullable(),
    attachments: z.array(AnnouncementAttachmentSchema),
  })
  .openapi('MyAnnouncement');
export const MyAnnouncementListQuery = ReadParamsSchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: UuidV7Schema.optional().openapi({ description: 'The `nextCursor` of the previous page.' }),
})
  .strict()
  .openapi('MyAnnouncementListQuery');
export const MyAnnouncementsResponse = z
  .object({ items: z.array(MyAnnouncementSchema), pageInfo: PageInfoSchema })
  .openapi('MyAnnouncements');
