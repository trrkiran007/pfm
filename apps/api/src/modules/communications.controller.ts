import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  AnnouncementAttachmentUploadBody,
  AnnouncementListQuery,
  CancelAnnouncementBody,
  CreateAnnouncementBody,
  MyAnnouncementListQuery,
  SendAnnouncementBody,
  UpdateAnnouncementBody,
  InAppNotificationListQuery,
  MessageListQuery,
  NotificationUsageQuery,
  NotificationTemplateListQuery,
  NotificationRuleListQuery,
  ReadParamsSchema,
  ResetNotificationRuleBody,
  UpdateCommunicationSettingsBody,
  UpdateNotificationRuleBody,
  UpdateNotificationPreferencesBody,
  PreviewNotificationTemplateBody,
  WhatsAppTemplateMappingListQuery,
  ResetNotificationTemplateBody,
  UpdateNotificationTemplateBody,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';

/**
 * COM-05, COM-08, COM-15 (I7 slice 1): the property's notification templates. Permissions (OQ-338), the communications module
 * (ORG-04) and the property checks live in the use case; the controller parses, calls and maps.
 */
@Controller({ path: 'properties', version: '1' })
export class NotificationTemplatesController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get(':propertyId/notification-templates')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(NotificationTemplateListQuery, query);
    const page = unwrap(
      await this.s.communications.templates.page(
        actor,
        id,
        { templateKey: q.templateKey, channel: q.channel },
        { limit: q.limit, cursor: q.cursor },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((i) => shape({ ...i }, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  @Put(':propertyId/notification-templates/:templateId')
  async update(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('templateId', ParseUuidV7Pipe) templateId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(UpdateNotificationTemplateBody, body);
    return unwrap(
      await this.s.communications.templates.update(
        actor,
        id,
        templateId,
        { subject: b.subject, body: b.body, whatsappTemplateId: b.whatsappTemplateId },
        b.version,
        meta,
      ),
    );
  }

  @Post(':propertyId/notification-templates/:templateId/reset')
  @HttpCode(200)
  async reset(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('templateId', ParseUuidV7Pipe) templateId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(ResetNotificationTemplateBody, body);
    return unwrap(await this.s.communications.templates.reset(actor, id, templateId, b.version, meta));
  }

  @Post(':propertyId/notification-templates/:templateId/preview')
  @HttpCode(200)
  async preview(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('templateId', ParseUuidV7Pipe) templateId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(PreviewNotificationTemplateBody, body ?? {});
    return unwrap(
      await this.s.communications.templates.preview(
        actor,
        id,
        templateId,
        { subject: b.subject, body: b.body, whatsappTemplateId: b.whatsappTemplateId },
        meta,
      ),
    );
  }

  /** COM-05 / ADR-0007: idempotent; the provider is called with no transaction open (ADR-0018). */
  @Post(':propertyId/notification-templates/:templateId/test-send')
  @HttpCode(200)
  @Idempotent()
  async testSend(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('templateId', ParseUuidV7Pipe) templateId: string,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
  ) {
    return unwrap(
      await this.s.communications.templates.testSend(
        actor,
        id,
        templateId,
        { key: idem.key, requestHash: idem.requestHash },
        meta,
      ),
    );
  }
}

/** COM-15 / OQ-334 / ADM-05: the WhatsApp template mappings, managed in the platform console. */
@Controller({ path: 'platform/messaging', version: '1' })
export class PlatformMessagingController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get('whatsapp-templates')
  async list(@CurrentActor() actor: Actor, @Query() query: unknown) {
    // m6 / API-08: the platform mapping list pages by limit and cursor and honours fields.
    const q = parse(WhatsAppTemplateMappingListQuery, query);
    const page = unwrap(
      await this.s.communications.whatsappTemplates.page(actor, { limit: q.limit, cursor: q.cursor }),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((i) => shape({ ...i }, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  @Post('whatsapp-templates/sync')
  @HttpCode(200)
  async sync(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta) {
    const r = unwrap(await this.s.communications.whatsappTemplates.sync(actor, meta));
    return { changed: r.changed, items: r.templates };
  }
}

/**
 * COM-06 / OQ-330 (I7 slice 2): the caller's own notification preferences and WhatsApp consent. The recipient (the caller's
 * member in the active property, else the caller as a user) is resolved in the use case; nothing is addressed by id.
 */
@Controller({ path: 'me', version: '1' })
export class MyNotificationPreferencesController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get('notification-preferences')
  async get(@CurrentActor() actor: Actor, @Query() query: unknown, @Meta() meta: RequestMeta) {
    const q = parse(ReadParamsSchema, query);
    return shape({ ...unwrap(await this.s.communications.preferences.get(actor, meta)) }, parseList(q.fields));
  }

  @Put('notification-preferences')
  async update(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    const b = parse(UpdateNotificationPreferencesBody, body);
    return unwrap(
      await this.s.communications.preferences.put(
        actor,
        { version: b.version, changes: b.changes, whatsappConsent: b.whatsappConsent ?? null },
        meta,
      ),
    );
  }
}

/** COM-08 (I7 slice 2): the channels a property enables, within its plan. Tenant admin and property manager. */
@Controller({ path: 'properties', version: '1' })
export class CommunicationSettingsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get(':propertyId/communication-settings')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(ReadParamsSchema, query);
    return shape({ ...unwrap(await this.s.communications.channelSettings.get(actor, id, meta)) }, parseList(q.fields));
  }

  @Put(':propertyId/communication-settings')
  async update(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(UpdateCommunicationSettingsBody, body);
    return unwrap(
      await this.s.communications.channelSettings.put(
        actor,
        id,
        // I7 slice 8 (COM-09): the quiet hours, when given (the use case answers 404 FEATURE_DISABLED with the flag off).
        {
          version: b.version,
          enabledChannels: b.enabledChannels,
          ...(b.quietHours ? { quietHours: b.quietHours } : {}),
        },
        meta,
      ),
    );
  }
}

/** BR-COM-06 / OQ-336 (I7 slice 2): the tenant's notification volume of a month. Tenant admin. */
@Controller({ path: 'tenant', version: '1' })
export class NotificationUsageController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get('notification-usage')
  async get(@CurrentActor() actor: Actor, @Query() query: unknown, @Meta() meta: RequestMeta) {
    const q = parse(NotificationUsageQuery, query);
    return shape(
      { ...unwrap(await this.s.communications.usage.get(actor, { usageMonth: q.usageMonth }, meta)) },
      parseList(q.fields),
    );
  }
}

/**
 * COM-01 (I7 slice 3): the caller's own in-app centre. The recipients (the caller as a user, and their member in the active
 * property) are resolved in the use case; an item is addressed by its id only and another person's is 404.
 */
@Controller({ path: 'me', version: '1' })
export class MyNotificationsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get('notifications')
  async list(@CurrentActor() actor: Actor, @Query() query: unknown, @Meta() meta: RequestMeta) {
    const q = parse(InAppNotificationListQuery, query);
    const page = unwrap(await this.s.communications.inApp.list(actor, { limit: q.limit, cursor: q.cursor }, meta));
    const fields = parseList(q.fields);
    return { items: page.items.map((i) => shape({ ...i }, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  @Get('notifications/unread-count')
  async unreadCount(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.communications.inApp.unreadCount(actor, meta));
  }

  @Post('notifications/read-all')
  @HttpCode(200)
  async readAll(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.communications.inApp.markAllRead(actor, meta));
  }

  @Post('notifications/:itemId/read')
  @HttpCode(200)
  async read(
    @CurrentActor() actor: Actor,
    @Param('itemId', ParseUuidV7Pipe) itemId: string,
    @Meta() meta: RequestMeta,
  ) {
    return unwrap(await this.s.communications.inApp.markRead(actor, itemId, meta));
  }
}

/** COM-07 (I7 slice 3): the property's delivery log (staff with the messaging read; auditor included). */
@Controller({ path: 'properties', version: '1' })
export class DeliveryLogController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get(':propertyId/messages')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(MessageListQuery, query);
    const page = unwrap(
      await this.s.communications.deliveryLog.list(
        actor,
        id,
        {
          limit: q.limit,
          cursor: q.cursor,
          filter: {
            status: q.status,
            channel: q.channel,
            notificationType: q.notificationType as never,
            memberId: q.memberId,
            unitId: q.unitId,
            from: q.from ? new Date(q.from) : undefined,
            to: q.to ? new Date(q.to) : undefined,
          },
        },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((i) => shape({ ...i }, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  @Get(':propertyId/messages/:messageId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('messageId', ParseUuidV7Pipe) messageId: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(ReadParamsSchema, query);
    return shape(
      { ...unwrap(await this.s.communications.deliveryLog.get(actor, id, messageId, meta)) },
      parseList(q.fields),
    );
  }
}

/** COM-03 (I7 slice 6): the property's dues reminder schedule. Tenant admin, property manager and accountant. */
@Controller({ path: 'properties', version: '1' })
export class NotificationRulesController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  /** R42 / OQ-400: the effective rule(s) and the default's id. */
  @Get(':propertyId/notification-rules')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(NotificationRuleListQuery, query);
    const page = unwrap(
      await this.s.communications.notificationRules.list(actor, propertyId, { limit: q.limit, cursor: q.cursor }, meta),
    );
    const fields = parseList(q.fields);
    return {
      items: page.items.map((i) => shape({ ...i }, fields)),
      defaultId: page.defaultId,
      pageInfo: pageInfo(page.nextCursor),
    };
  }

  /** R42 / OQ-400: removes the property's own rule (the default applies again). */
  @Post(':propertyId/notification-rules/:ruleId/reset')
  @HttpCode(200)
  async reset(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('ruleId', ParseUuidV7Pipe) ruleId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(ResetNotificationRuleBody, body);
    return unwrap(
      await this.s.communications.notificationRules.reset(actor, propertyId, ruleId, { version: b.version }, meta),
    );
  }

  @Get(':propertyId/notification-rules/:ruleId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('ruleId', ParseUuidV7Pipe) ruleId: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(ReadParamsSchema, query);
    return shape(
      { ...unwrap(await this.s.communications.notificationRules.get(actor, propertyId, ruleId, meta)) },
      parseList(q.fields),
    );
  }

  @Put(':propertyId/notification-rules/:ruleId')
  async update(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('ruleId', ParseUuidV7Pipe) ruleId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(UpdateNotificationRuleBody, body);
    return unwrap(
      await this.s.communications.notificationRules.put(
        actor,
        propertyId,
        ruleId,
        {
          version: b.version,
          offsetsDays: b.offsetsDays,
          sendTime: b.sendTime,
          channels: b.channels,
          enabled: b.enabled,
        },
        meta,
      ),
    );
  }
}

/**
 * COM-04 (I7 slice 7): the property's announcements. Permissions (OQ-338), the communications module (ORG-04), the property
 * checks and the logged 404s live in the use case; the controller parses, calls and maps.
 */
@Controller({ path: 'properties', version: '1' })
export class AnnouncementsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Post(':propertyId/announcements')
  async create(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(CreateAnnouncementBody, body);
    return unwrap(
      await this.s.communications.announcements.create(
        actor,
        propertyId,
        { title: b.title, body: b.body, audience: b.audience, channels: b.channels },
        meta,
      ),
    );
  }

  @Get(':propertyId/announcements')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(AnnouncementListQuery, query);
    const page = unwrap(
      await this.s.communications.announcements.list(
        actor,
        propertyId,
        { limit: q.limit, cursor: q.cursor, status: q.status },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((i) => shape({ ...i }, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  @Get(':propertyId/announcements/:announcementId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('announcementId', ParseUuidV7Pipe) announcementId: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(ReadParamsSchema, query);
    return shape(
      { ...unwrap(await this.s.communications.announcements.get(actor, propertyId, announcementId, meta)) },
      parseList(q.fields),
    );
  }

  @Patch(':propertyId/announcements/:announcementId')
  async update(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('announcementId', ParseUuidV7Pipe) announcementId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(UpdateAnnouncementBody, body);
    return unwrap(
      await this.s.communications.announcements.update(
        actor,
        propertyId,
        announcementId,
        {
          version: b.version,
          title: b.title,
          body: b.body,
          audience: b.audience,
          channels: b.channels,
          // R49 (OQ-437): a scheduled announcement's new time.
          scheduledAt: b.scheduledAt === undefined ? undefined : new Date(b.scheduledAt),
        },
        meta,
      ),
    );
  }

  /** BR-COM-05 / COM-06: counts per channel only. */
  @Post(':propertyId/announcements/:announcementId/audience-preview')
  @HttpCode(200)
  async preview(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('announcementId', ParseUuidV7Pipe) announcementId: string,
    @Meta() meta: RequestMeta,
  ) {
    return unwrap(await this.s.communications.announcements.preview(actor, propertyId, announcementId, meta));
  }

  /** COM-04 / ADR-0007: Idempotency-Key required; the same key replays the first answer. */
  @Post(':propertyId/announcements/:announcementId/send')
  @HttpCode(200)
  @Idempotent()
  async send(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('announcementId', ParseUuidV7Pipe) announcementId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
  ) {
    const b = parse(SendAnnouncementBody, body);
    const r = unwrap(
      await this.s.communications.announcements.send(
        actor,
        propertyId,
        announcementId,
        {
          version: b.version,
          scheduledAt: b.scheduledAt ? new Date(b.scheduledAt) : null,
          idempotency: { key: idem.key, requestHash: idem.requestHash },
        },
        meta,
      ),
    );
    return r.body;
  }

  @Post(':propertyId/announcements/:announcementId/cancel')
  @HttpCode(200)
  async cancel(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('announcementId', ParseUuidV7Pipe) announcementId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(CancelAnnouncementBody, body);
    return unwrap(
      await this.s.communications.announcements.cancel(actor, propertyId, announcementId, { version: b.version }, meta),
    );
  }

  /** OQ-326 / API-07: a presigned POST under a UUID key. */
  @Post(':propertyId/announcements/:announcementId/attachments/upload-url')
  @HttpCode(200)
  async requestUpload(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('announcementId', ParseUuidV7Pipe) announcementId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(AnnouncementAttachmentUploadBody, body);
    return unwrap(
      await this.s.communications.announcements.requestAttachmentUpload(
        actor,
        propertyId,
        announcementId,
        { fileName: b.fileName, contentType: b.contentType, sizeBytes: b.sizeBytes },
        meta,
      ),
    );
  }

  /** OQ-326: the stored object's type, size and magic bytes are checked. */
  @Post(':propertyId/announcements/:announcementId/attachments/:attachmentId/confirm')
  @HttpCode(200)
  async confirm(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) propertyId: string,
    @Param('announcementId', ParseUuidV7Pipe) announcementId: string,
    @Param('attachmentId', ParseUuidV7Pipe) attachmentId: string,
    @Meta() meta: RequestMeta,
  ) {
    return unwrap(
      await this.s.communications.announcements.confirmAttachment(
        actor,
        propertyId,
        announcementId,
        attachmentId,
        meta,
      ),
    );
  }
}

/** COM-04 / BR-ACC-02 (I7 slice 7): the announcements addressed to the caller. */
@Controller({ path: 'me', version: '1' })
export class MyAnnouncementsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get('announcements')
  async list(@CurrentActor() actor: Actor, @Query() query: unknown, @Meta() meta: RequestMeta) {
    const q = parse(MyAnnouncementListQuery, query);
    const page = unwrap(
      await this.s.communications.myAnnouncements.list(actor, { limit: q.limit, cursor: q.cursor }, meta),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((i) => shape({ ...i }, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  @Get('announcements/:announcementId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('announcementId', ParseUuidV7Pipe) announcementId: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(ReadParamsSchema, query);
    return shape(
      { ...unwrap(await this.s.communications.myAnnouncements.get(actor, announcementId, meta)) },
      parseList(q.fields),
    );
  }
}
