import {
  activeTenant,
  AppErrorCodes,
  appError,
  guard,
  notFoundLogged,
  type Page,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  catalogueEntry,
  noticeMergeValues,
  renderTemplate,
  type ChannelKind,
  type MessageStatus,
  type NotificationType,
} from '@propsquare/domain-communications';
import { domainError, err, ok, type Actor, type DomainError, type Permission } from '@propsquare/shared-kernel';
import type {
  DeliveryReadDeps,
  InAppItemRow,
  MessageEventRow,
  MessageFilter,
  MessageRow,
  PersonRef,
} from './delivery-ports';
import { resolveNotices } from './notice-facts';
import type { R } from './ports';

/**
 * I7 slice 3 (COM-01 in-app, COM-07 delivery log; I7.md "Endpoints"): the in-app centre of the caller (consumers and staff,
 * their own items only; nothing is addressed by another person's id) and the property's delivery log (staff; masked
 * destinations and status history only, never an address, number or message text).
 */

export interface InAppItemView {
  readonly id: string;
  readonly templateKey: string;
  readonly notificationType: NotificationType | null;
  readonly propertyId: string | null;
  readonly unitId: string | null;
  /** Rendered on read from the template revision the item was written with; null when it cannot be rendered now. */
  readonly title: string | null;
  readonly body: string | null;
  readonly readAt: string | null;
  readonly createdAt: string;
}

export interface MessageEventView {
  readonly fromStatus: MessageStatus | null;
  readonly toStatus: MessageStatus;
  readonly code: string | null;
  readonly at: string;
}

export interface MessageView {
  readonly id: string;
  readonly notificationId: string;
  readonly propertyId: string | null;
  readonly channel: ChannelKind;
  readonly templateKey: string;
  readonly notificationType: NotificationType | null;
  readonly recipient: { readonly kind: 'member' | 'user'; readonly id: string };
  readonly unitId: string | null;
  readonly status: MessageStatus;
  readonly attempts: number;
  readonly maskedDestination: string | null;
  readonly providerMessageId: string | null;
  readonly failureCode: string | null;
  readonly notBefore: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly events?: readonly MessageEventView[];
}

export interface ListQuery {
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/** I7.md "Endpoints": the delivery log is staff-only (auditor read); the template permission is the staff read of messaging. */
/** R24 / OQ-368: the delivery log has its own resource (every staff role reads it; the consumer has none). */
export const DELIVERY_LOG_PERMISSION: Permission = 'notification_message:read';
const ENTITY = 'message';

const forbidden = (permission: string): DomainError =>
  domainError('FORBIDDEN', 'You do not have permission for this action', [{ permission }]);
const notFound = (): DomainError => ({ code: 'NOT_FOUND', message: 'Not found' });

function eventView(e: MessageEventRow): MessageEventView {
  return { fromStatus: e.fromStatus, toStatus: e.toStatus, code: e.code, at: e.at.toISOString() };
}

function messageView(m: MessageRow, events?: readonly MessageEventRow[]): MessageView {
  return {
    id: m.id,
    notificationId: m.notificationId,
    propertyId: m.propertyId,
    channel: m.channel,
    templateKey: m.templateKey,
    notificationType: m.notificationType,
    recipient: { kind: m.recipientKind, id: m.recipientId },
    unitId: m.unitId,
    status: m.status,
    attempts: m.attempts,
    maskedDestination: m.maskedDestination,
    providerMessageId: m.providerMessageId,
    failureCode: m.failureCode,
    notBefore: m.notBefore ? m.notBefore.toISOString() : null,
    createdAt: m.createdAt.toISOString(),
    updatedAt: m.updatedAt.toISOString(),
    ...(events ? { events: events.map(eventView) } : {}),
  };
}

/** COM-01 in-app centre: `GET /me/notifications`, `/unread-count`, `POST /me/notifications/{itemId}/read`, `/read-all`. */
export class InAppCentreService {
  constructor(private readonly d: DeliveryReadDeps) {}

  /** The caller as a user, and as their member in the active property when they are one. */
  private async recipientsOf(actor: Actor): R<{ tenantId: string; recipients: PersonRef[] }> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const recipients: PersonRef[] = [{ kind: 'user', id: actor.userId }];
    const propertyId = actor.activePropertyId;
    if (propertyId) {
      const memberId = await this.d.members.memberIdForUser({ tenantId: tid.value, propertyId, userId: actor.userId });
      if (memberId) recipients.push({ kind: 'member', id: memberId });
    }
    return ok({ tenantId: tid.value, recipients });
  }

  async list(actor: Actor, query: ListQuery, _meta: RequestMeta): R<Page<InAppItemView>> {
    const who = await this.recipientsOf(actor);
    if (!who.ok) return who;
    const { tenantId, recipients } = who.value;
    const read = await this.d.uow.run({ tenantId, propertyId: null, userId: actor.userId }, async (tx) => {
      const page = await tx.inApp.page(recipients, { limit: query.limit, cursor: query.cursor });
      const revisionIds = [...new Set(page.items.map((i) => i.templateRevisionId).filter((r): r is string => !!r))];
      const revisions = revisionIds.length ? await tx.revisionTexts.getMany(revisionIds) : [];
      return { page, revisions: new Map(revisions.map((r) => [r.id, r] as const)) };
    });
    const views = await this.render(tenantId, read.page.items, read.revisions);
    return ok({ items: views, nextCursor: read.page.nextCursor });
  }

  async unreadCount(actor: Actor, _meta: RequestMeta): R<{ count: number }> {
    const who = await this.recipientsOf(actor);
    if (!who.ok) return who;
    const { tenantId, recipients } = who.value;
    const count = await this.d.uow.run({ tenantId, propertyId: null, userId: actor.userId }, (tx) =>
      tx.inApp.unreadCount(recipients),
    );
    return ok({ count });
  }

  /** Marking an item read twice keeps the first instant; another person's item is 404 (and the attempt recorded). */
  async markRead(actor: Actor, itemId: string, meta: RequestMeta): R<InAppItemView> {
    const who = await this.recipientsOf(actor);
    if (!who.ok) return who;
    const { tenantId, recipients } = who.value;
    const now = this.d.clock.now();
    const read = await this.d.uow.run({ tenantId, propertyId: null, userId: actor.userId }, async (tx) => {
      const item = await tx.inApp.get(itemId, recipients);
      if (!item) return null;
      if (!item.readAt) await tx.inApp.markRead(itemId, recipients, now);
      const after = await tx.inApp.get(itemId, recipients);
      const revisions = after?.templateRevisionId ? await tx.revisionTexts.getMany([after.templateRevisionId]) : [];
      return { item: after, revisions: new Map(revisions.map((r) => [r.id, r] as const)) };
    });
    if (!read?.item) {
      await this.d.denials.recordDenied({
        actor,
        // R25 m7: logged under the delivery resource (R24 / OQ-368), not announcement:read.
        permission: DELIVERY_LOG_PERMISSION,
        target: { tenantId, propertyId: null, entityType: 'in_app_item', entityId: itemId },
        meta,
      });
      return err(notFound());
    }
    const [view] = await this.render(tenantId, [read.item], read.revisions);
    return ok(view!);
  }

  async markAllRead(actor: Actor, _meta: RequestMeta): R<{ updated: number }> {
    const who = await this.recipientsOf(actor);
    if (!who.ok) return who;
    const { tenantId, recipients } = who.value;
    const now = this.d.clock.now();
    const updated = await this.d.uow.run({ tenantId, propertyId: null, userId: actor.userId }, (tx) =>
      tx.inApp.markAllRead(recipients, now),
    );
    return ok({ updated });
  }

  /** In-app items are rendered on read from their stored revision and data (I7.md "Privacy"); names are fetched, not stored. */
  private async render(
    tenantId: string,
    items: readonly InAppItemRow[],
    revisions: ReadonlyMap<string, { subject: string | null; body: string | null; templateKey: string }>,
  ): Promise<InAppItemView[]> {
    const resolved = await resolveNotices(
      this.d,
      tenantId,
      items.map((i) => ({
        propertyId: i.propertyId,
        recipient: { kind: i.recipientKind, id: i.recipientId },
        unitId: i.unitId,
        data: i.data,
      })),
    );
    return items.map((item, n) => {
      const entry = catalogueEntry(item.templateKey);
      const revision = item.templateRevisionId ? revisions.get(item.templateRevisionId) : undefined;
      const facts = resolved[n];
      let title: string | null = null;
      let body: string | null = null;
      if (entry && revision && facts) {
        const r = renderTemplate(
          entry,
          { templateKey: item.templateKey, channel: 'in_app', subject: revision.subject, body: revision.body },
          noticeMergeValues(item.data, facts.facts, item.templateKey),
          { timeZone: facts.timeZone },
        );
        if (r.ok && r.value.channel === 'in_app') {
          title = r.value.title;
          body = r.value.body;
        }
      }
      return {
        id: item.id,
        templateKey: item.templateKey,
        notificationType: item.notificationType,
        propertyId: item.propertyId,
        unitId: item.unitId,
        title,
        body,
        readAt: item.readAt ? item.readAt.toISOString() : null,
        createdAt: item.createdAt.toISOString(),
      };
    });
  }
}

/** COM-07 delivery log: `GET /properties/{propertyId}/messages` and `/messages/{messageId}` (staff, auditor read). */
export class DeliveryLogService {
  constructor(private readonly d: DeliveryReadDeps) {}

  private async enter(actor: Actor, propertyId: string, entityId: string | null, meta: RequestMeta): R<string> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType: ENTITY, entityId };
    const g = await guard(this.d.denials, actor, DELIVERY_LOG_PERMISSION, target, meta);
    if (!g.ok) return g;
    if (!g.value.unrestricted) return err(forbidden(DELIVERY_LOG_PERMISSION));
    const [facts] = await this.d.properties.facts(tid.value, [propertyId]);
    if (!facts || facts.id !== propertyId)
      return notFoundLogged(this.d.denials, actor, DELIVERY_LOG_PERMISSION, target, meta);
    if (!(await this.d.modules.isEnabled(tid.value, propertyId)))
      return err(
        appError(AppErrorCodes.MODULE_DISABLED, 'The communications module is not enabled for this property', [
          { module: 'communications' },
        ]),
      );
    return ok(tid.value);
  }

  async list(
    actor: Actor,
    propertyId: string,
    query: ListQuery & { readonly filter: MessageFilter },
    meta: RequestMeta,
  ): R<Page<MessageView>> {
    const e = await this.enter(actor, propertyId, null, meta);
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value, propertyId, userId: actor.userId }, async (tx) => {
      const page = await tx.messages.page(
        { ...query.filter, propertyId },
        { limit: query.limit, cursor: query.cursor },
      );
      return ok({ items: page.items.map((m) => messageView(m)), nextCursor: page.nextCursor });
    });
  }

  async get(actor: Actor, propertyId: string, messageId: string, meta: RequestMeta): R<MessageView> {
    const e = await this.enter(actor, propertyId, messageId, meta);
    if (!e.ok) return e;
    const found = await this.d.uow.run({ tenantId: e.value, propertyId, userId: actor.userId }, async (tx) => {
      const m = await tx.messages.get(messageId);
      if (!m || m.propertyId !== propertyId) return null;
      return messageView(m, (await tx.messages.events([m.id])).get(m.id) ?? []);
    });
    if (!found)
      return notFoundLogged(
        this.d.denials,
        actor,
        DELIVERY_LOG_PERMISSION,
        { tenantId: e.value, propertyId, entityType: ENTITY, entityId: messageId },
        meta,
      );
    return ok(found);
  }
}
