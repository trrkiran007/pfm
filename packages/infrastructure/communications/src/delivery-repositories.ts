import type {
  CommunicationsDeliveryTx,
  CommunicationsDeliveryUnitOfWork,
  CommunicationsScope,
  InAppItemRepository,
  InAppItemRow,
  MessageEventRow,
  MessageFilter,
  MessageRepository,
  MessageRow,
  NewInAppItem,
  NewMessage,
  NotificationRecord,
  NotificationRepository,
  PersonRef,
  RevisionText,
  TemplateRevisionReader,
} from '@propsquare/application-communications';
import type { Page, PageRequest } from '@propsquare/application-kernel';
import type { ChannelKind, MessageStatus, NoticeData, NotificationType } from '@propsquare/domain-communications';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import { checkedCursor, withRequestTransaction, type CursorKind, type PoolClient } from '@propsquare/platform';
import { PgProviderCallbackRepository } from './callback-repositories';
import { PgNotificationRuleRepository } from './reminder-repositories';
import { DrizzleNotificationTemplateRepository, DrizzleWhatsAppMappingRepository } from './repositories';
import { communicationsSettingsTx } from './settings-repositories';
import type { CommunicationsInfraDeps } from './unit-of-work';

/**
 * I7 slice 3 (COM-01, COM-07, BR-COM-02, BR-COM-04, ADR-0018): the adapters of notifications, messages, their history and the
 * in-app centre. Migration 0122 is authoritative. Every query runs in the caller's transaction under its RLS context; the tenant
 * comes from that context (the WITH CHECK of the policies refuses any other). No contact, name or rendered text is stored.
 */

const encodeCursor = (parts: string[]) => Buffer.from(parts.join('\u0000')).toString('base64url');
const decodeCursor = (c: string | undefined, kinds: readonly CursorKind[]): string[] | null => {
  if (!c) return null;
  return checkedCursor(Buffer.from(c, 'base64url').toString('utf8').split('\u0000'), kinds);
};
const clampLimit = (n: number) => Math.min(Math.max(Math.trunc(n) || 50, 1), 200);

export class PgNotificationRepository implements NotificationRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
  ) {}

  async insert(r: NotificationRecord): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `INSERT INTO communications.notification
         (id, tenant_id, property_id, source_event_id, source_type, template_key, notification_type, recipient_key, unit_id,
          data, decisions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (tenant_id, source_event_id, recipient_key) DO NOTHING`,
      [
        r.id,
        this.tenantId,
        r.propertyId,
        r.sourceEventId,
        r.sourceType,
        r.templateKey,
        r.notificationType,
        r.recipientKey,
        r.unitId,
        JSON.stringify(r.data),
        JSON.stringify(r.decisions),
      ],
    );
    return (rowCount ?? 0) === 1;
  }
}

interface MessageDbRow {
  id: string;
  notification_id: string;
  property_id: string | null;
  source_event_id: string;
  recipient_kind: 'member' | 'user';
  recipient_id: string;
  channel: Exclude<ChannelKind, 'in_app'>;
  template_key: string;
  notification_type: NotificationType | null;
  unit_id: string | null;
  data: NoticeData;
  status: MessageStatus;
  attempts: number;
  not_before: Date | null;
  claimed_until: Date | null;
  provider_message_id: string | null;
  masked_destination: string | null;
  failure_code: string | null;
  created_at: Date;
  updated_at: Date;
  version: number;
}

const MESSAGE_COLUMNS = `id, notification_id, property_id, source_event_id, recipient_kind, recipient_id, channel, template_key,
  notification_type, unit_id, data, status, attempts, not_before, claimed_until, provider_message_id, masked_destination,
  failure_code, created_at, updated_at, version`;

const toMessage = (r: MessageDbRow): MessageRow => ({
  id: r.id,
  notificationId: r.notification_id,
  propertyId: r.property_id,
  sourceEventId: r.source_event_id,
  recipientKind: r.recipient_kind,
  recipientId: r.recipient_id,
  channel: r.channel,
  templateKey: r.template_key,
  notificationType: r.notification_type,
  unitId: r.unit_id,
  data: r.data,
  status: r.status,
  attempts: r.attempts,
  notBefore: r.not_before,
  claimedUntil: r.claimed_until,
  providerMessageId: r.provider_message_id,
  maskedDestination: r.masked_destination,
  failureCode: r.failure_code,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  version: r.version,
});

export class PgMessageRepository implements MessageRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly now: () => Date,
  ) {}

  async insert(m: NewMessage): Promise<boolean> {
    const at = this.now();
    const { rowCount } = await this.client.query(
      `INSERT INTO communications.message
         (id, tenant_id, property_id, notification_id, source_event_id, recipient_kind, recipient_id, channel, template_key,
          notification_type, unit_id, data, not_before, created_at, updated_at, held_for)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14, $15)
       ON CONFLICT (tenant_id, source_event_id, recipient_kind, recipient_id, channel) DO NOTHING`,
      [
        m.id,
        this.tenantId,
        m.propertyId,
        m.notificationId,
        m.sourceEventId,
        m.recipientKind,
        m.recipientId,
        m.channel,
        m.templateKey,
        m.notificationType,
        m.unitId,
        JSON.stringify(m.data),
        m.notBefore,
        at,
        // I7 slice 8 (COM-09, migration 0144): the quiet-hours mark of a held message (NULL otherwise).
        m.heldFor ?? null,
      ],
    );
    return (rowCount ?? 0) === 1;
  }

  async get(id: string): Promise<MessageRow | null> {
    const { rows } = await this.client.query<MessageDbRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM communications.message WHERE id = $1`,
      [id],
    );
    return rows[0] ? toMessage(rows[0]) : null;
  }

  async claim(id: string, now: Date): Promise<MessageRow | null> {
    const { rows } = await this.client.query<MessageDbRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM communications.message
        WHERE id = $1 AND status = 'queued'
          AND (not_before IS NULL OR not_before <= $2)
          AND (claimed_until IS NULL OR claimed_until < $2)
        FOR UPDATE SKIP LOCKED`,
      [id, now],
    );
    return rows[0] ? toMessage(rows[0]) : null;
  }

  async lock(id: string): Promise<MessageRow | null> {
    const { rows } = await this.client.query<MessageDbRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM communications.message WHERE id = $1 FOR UPDATE`,
      [id],
    );
    return rows[0] ? toMessage(rows[0]) : null;
  }

  async recordAttempt(id: string, attempts: number, claimedUntil: Date): Promise<void> {
    await this.client.query(
      // n1: an attempt ends any quiet-hours hold (the mark stays only on queued rows that are still held).
      `UPDATE communications.message
          SET attempts = $2, claimed_until = $3, held_for = NULL, version = version + 1, updated_at = $4
        WHERE id = $1`,
      [id, attempts, claimedUntil, this.now()],
    );
  }

  /** R25 m4 / A02: the row moves only from `move.from` (`AND status = $from`); false when no row did. */
  async setStatus(
    id: string,
    move: { readonly from: MessageStatus; readonly to: MessageStatus },
    f: { providerMessageId?: string | null; failureCode?: string | null; maskedDestination?: string | null },
  ): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE communications.message
          SET status = $2, claimed_until = NULL,
              provider_message_id = CASE WHEN $3::boolean THEN $4 ELSE provider_message_id END,
              failure_code = CASE WHEN $5::boolean THEN $6 ELSE failure_code END,
              masked_destination = CASE WHEN $7::boolean THEN $8 ELSE masked_destination END,
              version = version + 1, updated_at = $9
        WHERE id = $1 AND status = $10`,
      [
        id,
        move.to,
        f.providerMessageId !== undefined,
        f.providerMessageId ?? null,
        f.failureCode !== undefined,
        f.failureCode ?? null,
        f.maskedDestination !== undefined,
        f.maskedDestination ?? null,
        this.now(),
        move.from,
      ],
    );
    return (rowCount ?? 0) > 0;
  }

  async scheduleRetry(id: string, notBefore: Date, failureCode: string): Promise<void> {
    await this.client.query(
      `UPDATE communications.message
          SET not_before = $2, claimed_until = NULL, failure_code = $3, version = version + 1, updated_at = $4,
              held_for = NULL
        WHERE id = $1 AND status = 'queued'`,
      [id, notBefore, failureCode, this.now()],
    );
  }

  async claimableIds(
    now: Date,
    createdBefore: Date,
    limit: number,
  ): Promise<{ readonly id: string; readonly propertyId: string | null }[]> {
    const { rows } = await this.client.query<{ id: string; property_id: string | null }>(
      `SELECT id, property_id FROM communications.message
        WHERE status = 'queued'
          AND (not_before IS NULL OR not_before <= $1)
          AND (claimed_until IS NULL OR claimed_until < $1)
          AND (attempts > 0 OR created_at < $2)
        ORDER BY created_at, id
        LIMIT $3`,
      [now, createdBefore, limit],
    );
    return rows.map((r) => ({ id: r.id, propertyId: r.property_id }));
  }

  async page(filter: MessageFilter, request: PageRequest): Promise<Page<MessageRow>> {
    const limit = clampLimit(request.limit);
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };
    // R25 m2: the log filters its property itself (RLS is the second line, ADR-0004).
    if (filter.propertyId) add('property_id = ?', filter.propertyId);
    if (filter.status) add('status = ?', filter.status);
    if (filter.channel) add('channel = ?', filter.channel);
    if (filter.notificationType) add('notification_type = ?', filter.notificationType);
    if (filter.memberId) {
      add("recipient_kind = 'member' AND recipient_id = ?", filter.memberId);
    }
    if (filter.unitId) add('unit_id = ?', filter.unitId);
    if (filter.from) add('created_at >= ?', filter.from);
    if (filter.to) add('created_at < ?', filter.to);
    const c = decodeCursor(request.cursor, ['instant', 'uuid']);
    if (c) {
      params.push(c[0], c[1]);
      where.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    params.push(limit + 1);
    const { rows } = await this.client.query<MessageDbRow>(
      `SELECT ${MESSAGE_COLUMNS} FROM communications.message
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY created_at DESC, id DESC
        LIMIT $${params.length}`,
      params,
    );
    const items = rows.slice(0, limit).map(toMessage);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? encodeCursor([last.createdAt.toISOString(), last.id]) : null,
    };
  }

  async events(messageIds: readonly string[]): Promise<Map<string, MessageEventRow[]>> {
    const out = new Map<string, MessageEventRow[]>(messageIds.map((id) => [id, []]));
    if (messageIds.length === 0) return out;
    const { rows } = await this.client.query<{
      id: string;
      message_id: string;
      from_status: MessageStatus | null;
      to_status: MessageStatus;
      code: string | null;
      at: Date;
    }>(
      `SELECT id, message_id, from_status, to_status, code, at FROM communications.message_event
        WHERE message_id = ANY($1::uuid[]) ORDER BY at, id`,
      [messageIds],
    );
    for (const r of rows)
      out.get(r.message_id)?.push({
        id: r.id,
        messageId: r.message_id,
        fromStatus: r.from_status,
        toStatus: r.to_status,
        code: r.code,
        at: r.at,
      });
    return out;
  }

  async appendEvent(e: MessageEventRow): Promise<void> {
    await this.client.query(
      `INSERT INTO communications.message_event (id, tenant_id, property_id, message_id, from_status, to_status, code, at)
       SELECT $1, $2, m.property_id, m.id, $4, $5, $6, $7 FROM communications.message m WHERE m.id = $3`,
      [e.id, this.tenantId, e.messageId, e.fromStatus, e.toStatus, e.code, e.at],
    );
  }
}

interface InAppDbRow {
  id: string;
  notification_id: string;
  property_id: string | null;
  recipient_kind: 'member' | 'user';
  recipient_id: string;
  template_key: string;
  notification_type: NotificationType | null;
  template_revision_id: string | null;
  unit_id: string | null;
  data: NoticeData;
  read_at: Date | null;
  created_at: Date;
}

const IN_APP_COLUMNS = `id, notification_id, property_id, recipient_kind, recipient_id, template_key, notification_type,
  template_revision_id, unit_id, data, read_at, created_at`;

const toInApp = (r: InAppDbRow): InAppItemRow => ({
  id: r.id,
  notificationId: r.notification_id,
  propertyId: r.property_id,
  recipientKind: r.recipient_kind,
  recipientId: r.recipient_id,
  templateKey: r.template_key,
  notificationType: r.notification_type,
  templateRevisionId: r.template_revision_id,
  unitId: r.unit_id,
  data: r.data,
  readAt: r.read_at,
  createdAt: r.created_at,
});

/** `(recipient_kind, recipient_id) IN (...)` over the caller's own references only, as bound parameters. */
function ofRecipients(recipients: readonly PersonRef[], first: number): { sql: string; params: string[] } {
  const params: string[] = [];
  const parts = recipients.map((r) => {
    params.push(r.kind, r.id);
    return `(recipient_kind = $${first + params.length - 2} AND recipient_id = $${first + params.length - 1}::uuid)`;
  });
  return { sql: parts.length ? `(${parts.join(' OR ')})` : 'false', params };
}

export class PgInAppItemRepository implements InAppItemRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly now: () => Date,
  ) {}

  async insert(i: NewInAppItem): Promise<boolean> {
    const at = this.now();
    const { rowCount } = await this.client.query(
      `INSERT INTO communications.in_app_item
         (id, tenant_id, property_id, notification_id, source_event_id, recipient_kind, recipient_id, template_key,
          notification_type, template_revision_id, unit_id, data, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)
       ON CONFLICT (tenant_id, source_event_id, recipient_kind, recipient_id) DO NOTHING`,
      [
        i.id,
        this.tenantId,
        i.propertyId,
        i.notificationId,
        i.sourceEventId,
        i.recipientKind,
        i.recipientId,
        i.templateKey,
        i.notificationType,
        i.templateRevisionId,
        i.unitId,
        JSON.stringify(i.data),
        at,
      ],
    );
    return (rowCount ?? 0) === 1;
  }

  async page(recipients: readonly PersonRef[], request: PageRequest): Promise<Page<InAppItemRow>> {
    const limit = clampLimit(request.limit);
    const who = ofRecipients(recipients, 1);
    const params: unknown[] = [...who.params];
    let cursorSql = '';
    const c = decodeCursor(request.cursor, ['instant', 'uuid']);
    if (c) {
      params.push(c[0], c[1]);
      cursorSql = ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }
    params.push(limit + 1);
    const { rows } = await this.client.query<InAppDbRow>(
      `SELECT ${IN_APP_COLUMNS} FROM communications.in_app_item
        WHERE ${who.sql}${cursorSql}
        ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    const items = rows.slice(0, limit).map(toInApp);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? encodeCursor([last.createdAt.toISOString(), last.id]) : null,
    };
  }

  async unreadCount(recipients: readonly PersonRef[]): Promise<number> {
    const who = ofRecipients(recipients, 1);
    const { rows } = await this.client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.in_app_item WHERE read_at IS NULL AND ${who.sql}`,
      who.params,
    );
    return rows[0]?.n ?? 0;
  }

  async get(id: string, recipients: readonly PersonRef[]): Promise<InAppItemRow | null> {
    const who = ofRecipients(recipients, 2);
    const { rows } = await this.client.query<InAppDbRow>(
      `SELECT ${IN_APP_COLUMNS} FROM communications.in_app_item WHERE id = $1 AND ${who.sql}`,
      [id, ...who.params],
    );
    return rows[0] ? toInApp(rows[0]) : null;
  }

  async markRead(id: string, recipients: readonly PersonRef[], at: Date): Promise<boolean> {
    const who = ofRecipients(recipients, 3);
    const { rowCount } = await this.client.query(
      `UPDATE communications.in_app_item SET read_at = $2, version = version + 1, updated_at = $2
        WHERE id = $1 AND read_at IS NULL AND ${who.sql}`,
      [id, at, ...who.params],
    );
    return (rowCount ?? 0) === 1;
  }

  async markAllRead(recipients: readonly PersonRef[], at: Date): Promise<number> {
    const who = ofRecipients(recipients, 2);
    const { rowCount } = await this.client.query(
      `UPDATE communications.in_app_item SET read_at = $1, version = version + 1, updated_at = $1
        WHERE read_at IS NULL AND ${who.sql}`,
      [at, ...who.params],
    );
    return rowCount ?? 0;
  }
}

export class PgTemplateRevisionReader implements TemplateRevisionReader {
  constructor(private readonly client: PoolClient) {}

  async currentOf(
    templates: readonly { readonly id: string; readonly version: number }[],
  ): Promise<Map<string, string>> {
    if (templates.length === 0) return new Map();
    const { rows } = await this.client.query<{ template_id: string; id: string }>(
      `SELECT DISTINCT ON (r.template_id) r.template_id, r.id
         FROM communications.notification_template_revision r
         JOIN unnest($1::uuid[], $2::int[]) AS t(id, version) ON t.id = r.template_id AND t.version = r.template_version
        ORDER BY r.template_id, r.created_at DESC, r.id DESC`,
      [templates.map((t) => t.id), templates.map((t) => t.version)],
    );
    return new Map(rows.map((r) => [r.template_id, r.id]));
  }

  async getMany(ids: readonly string[]): Promise<RevisionText[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.client.query<{
      id: string;
      template_key: string;
      channel: ChannelKind;
      subject: string | null;
      body: string | null;
    }>(
      `SELECT id, template_key, channel, subject, body FROM communications.notification_template_revision
        WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return rows.map((r) => ({
      id: r.id,
      templateKey: r.template_key,
      channel: r.channel,
      subject: r.subject,
      body: r.body,
    }));
  }
}

/**
 * The delivery unit of work (I7 slice 3): one transaction in the `communications` schema with the RLS context of its scope. A
 * scope without a tenant is refused.
 */
export class PgCommunicationsDeliveryUnitOfWork implements CommunicationsDeliveryUnitOfWork {
  constructor(private readonly d: CommunicationsInfraDeps) {}

  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T> {
    const tenantId = scope.tenantId;
    if (!tenantId) return Promise.reject(new Error('a communications delivery transaction needs a tenant'));
    const actor = scope.userId ?? null;
    const propertyId = scope.propertyId ?? null;
    const now = () => this.d.clock.now();
    return withRequestTransaction(this.d.pool, { tenantId, propertyId, userId: actor }, ({ client, db }) =>
      fn({
        ...communicationsSettingsTx(client, tenantId, propertyId, actor, this.d),
        audit: new PgAuditRecorder(client, this.d),
        notifications: new PgNotificationRepository(client, tenantId),
        messages: new PgMessageRepository(client, tenantId, now),
        inApp: new PgInAppItemRepository(client, tenantId, now),
        templates: new DrizzleNotificationTemplateRepository(db, propertyId, actor, this.d.clock),
        revisionTexts: new PgTemplateRevisionReader(client),
        whatsapp: new DrizzleWhatsAppMappingRepository(db, actor),
        callbacks: new PgProviderCallbackRepository(client, tenantId, now),
        // R43 / OQ-407: the dues reminder rule re-read at send time (the default and the property's own rule).
        reminderRules: new PgNotificationRuleRepository(client, tenantId, propertyId, actor, this.d.clock),
      }),
    );
  }
}
