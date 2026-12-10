import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  NotificationTemplateListQuery,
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
