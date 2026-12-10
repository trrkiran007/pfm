import { UuidV7Schema } from '../common';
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
