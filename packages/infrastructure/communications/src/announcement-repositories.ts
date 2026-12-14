import {
  type AnnouncementAttachmentRepository,
  type AnnouncementContent,
  type AnnouncementFilter,
  type AnnouncementRecipientRepository,
  type AnnouncementRepository,
  type CommunicationsAnnouncementTx,
  type CommunicationsAnnouncementUnitOfWork,
  type CommunicationsScope,
  type DueAnnouncementRef,
  type NewAnnouncement,
  type StaleAnnouncementRef,
  type StoredAnnouncement,
  type StoredAttachment,
  StoredAudienceUnreadable,
} from '@propsquare/application-communications';
import type { Page, PageRequest } from '@propsquare/application-kernel';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import {
  ANNOUNCEMENT_FANOUT_MAX_RESUMES,
  isAnnouncementCancelReason,
  isAnnouncementStatus,
  isAttachmentType,
  parseAudienceSpec,
  type AnnouncementCancelReason,
  type AnnouncementStatus,
  type ChannelKind,
} from '@propsquare/domain-communications';
import { PgIdempotencyLedger, withRequestTransaction, type PoolClient } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import {
  PgInAppItemRepository,
  PgMessageRepository,
  PgNotificationRepository,
  PgTemplateRevisionReader,
} from './delivery-repositories';
import { DrizzleNotificationTemplateRepository, DrizzleWhatsAppMappingRepository } from './repositories';
import { COMMUNICATIONS_SCHEMA } from './schema';
import { communicationsSettingsTx } from './settings-repositories';
import {
  COMMUNICATIONS_IDEMPOTENCY_RETENTION_MS,
  COMMUNICATIONS_PENDING_CLAIM_LEASE_MS,
  type CommunicationsInfraDeps,
} from './unit-of-work';

/**
 * I7 slice 7 (COM-04, BR-COM-02, OQ-326, OQ-335): the adapters of announcements. Migration 0138 is authoritative. Every query
 * runs in the caller's transaction with its RLS context; tenant and property come from that context (the WITH CHECK of the
 * policies refuses anything else) and the explicit tenant filters repeat it (defence in depth, ADR-0004).
 */

interface AnnouncementDbRow {
  id: string;
  tenant_id: string;
  property_id: string;
  title: string;
  body: string;
  audience: unknown;
  channels: string[];
  status: string;
  scheduled_at: Date | null;
  send_started_at: Date | null;
  sent_at: Date | null;
  cancelled_at: Date | null;
  recipients_resolved_at: Date | null;
  recipient_count: number | null;
  cancel_reason: string | null;
  resume_count: number;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  version: number;
}

const COLUMNS = `id::text, tenant_id::text, property_id::text, title, body, audience, channels, status, scheduled_at,
  send_started_at, sent_at, cancelled_at, recipients_resolved_at, recipient_count, cancel_reason, resume_count,
  created_by::text, created_at, updated_at, version`;

function toAnnouncement(r: AnnouncementDbRow): StoredAnnouncement {
  const audience = parseAudienceSpec(r.audience);
  // R50 M3: never a silent skip; the fan-out stops the row and alerts (StoredAudienceUnreadable).
  if (!audience.ok) throw new StoredAudienceUnreadable(r.id);
  if (!isAnnouncementStatus(r.status)) throw new Error(`announcement ${r.id}: unknown status`);
  const cancelReason: AnnouncementCancelReason | null =
    r.cancel_reason !== null && isAnnouncementCancelReason(r.cancel_reason) ? r.cancel_reason : null;
  if (r.cancel_reason !== null && cancelReason === null) throw new Error(`announcement ${r.id}: unknown cancel reason`);
  return {
    id: r.id,
    tenantId: r.tenant_id,
    propertyId: r.property_id,
    title: r.title,
    body: r.body,
    audience: audience.value,
    channels: r.channels as ChannelKind[],
    status: r.status,
    scheduledAt: r.scheduled_at,
    sendStartedAt: r.send_started_at,
    sentAt: r.sent_at,
    cancelledAt: r.cancelled_at,
    recipientsResolvedAt: r.recipients_resolved_at,
    recipientCount: r.recipient_count,
    cancelReason,
    resumeCount: r.resume_count,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    version: r.version,
  };
}

export class PgAnnouncementRepository implements AnnouncementRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actor: string | null,
    private readonly clock: Clock,
  ) {}

  private property(): string {
    if (!this.propertyId) throw new Error('an announcement write needs a property in scope');
    return this.propertyId;
  }

  async insert(row: NewAnnouncement): Promise<StoredAnnouncement> {
    const now = this.clock.now();
    const { rows } = await this.client.query<AnnouncementDbRow>(
      `INSERT INTO communications.announcement
         (id, tenant_id, property_id, title, body, audience, channels, created_at, updated_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::text[], $8, $8, $9, $9)
       RETURNING ${COLUMNS}`,
      [
        row.id,
        this.tenantId,
        this.property(),
        row.title,
        row.body,
        JSON.stringify(row.audience),
        [...row.channels],
        now,
        this.actor,
      ],
    );
    return toAnnouncement(rows[0]!);
  }

  async get(id: string, opts: { readonly forUpdate?: boolean } = {}): Promise<StoredAnnouncement | null> {
    const { rows } = await this.client.query<AnnouncementDbRow>(
      `SELECT ${COLUMNS} FROM communications.announcement
        WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR property_id = $3::uuid)
        ${opts.forUpdate ? 'FOR UPDATE' : ''}`,
      [id, this.tenantId, this.propertyId],
    );
    return rows[0] ? toAnnouncement(rows[0]) : null;
  }

  async getMany(ids: readonly string[]): Promise<StoredAnnouncement[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.client.query<AnnouncementDbRow>(
      `SELECT ${COLUMNS} FROM communications.announcement
        WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND ($3::uuid IS NULL OR property_id = $3::uuid)`,
      [[...ids], this.tenantId, this.propertyId],
    );
    return rows.map(toAnnouncement);
  }

  async page(filter: AnnouncementFilter, request: PageRequest): Promise<Page<StoredAnnouncement>> {
    const { rows } = await this.client.query<AnnouncementDbRow>(
      `SELECT ${COLUMNS} FROM communications.announcement
        WHERE tenant_id = $1 AND ($2::uuid IS NULL OR property_id = $2::uuid)
          AND ($3::text IS NULL OR status = $3) AND ($4::uuid IS NULL OR id < $4::uuid)
        ORDER BY id DESC
        LIMIT $5`,
      [this.tenantId, this.propertyId, filter.status ?? null, request.cursor ?? null, request.limit + 1],
    );
    const items = rows.slice(0, request.limit).map(toAnnouncement);
    return { items, nextCursor: rows.length > request.limit ? (items.at(-1)?.id ?? null) : null };
  }

  async updateContent(
    id: string,
    content: AnnouncementContent,
    expectedVersion: number,
    scheduledAt?: Date,
  ): Promise<StoredAnnouncement | null> {
    // R49 (OQ-437): a draft or a scheduled row; a new time only for a scheduled one (the status never changes here).
    const { rows } = await this.client.query<AnnouncementDbRow>(
      `UPDATE communications.announcement
          SET title = $4, body = $5, audience = $6::jsonb, channels = $7::text[], updated_at = $8, updated_by = $9,
              scheduled_at = CASE WHEN status = 'scheduled' THEN COALESCE($10::timestamptz, scheduled_at) ELSE scheduled_at END,
              version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND version = $3 AND status IN ('draft', 'scheduled')
       RETURNING ${COLUMNS}`,
      [
        id,
        this.tenantId,
        expectedVersion,
        content.title,
        content.body,
        JSON.stringify(content.audience),
        [...content.channels],
        this.clock.now(),
        this.actor,
        scheduledAt ?? null,
      ],
    );
    return rows[0] ? toAnnouncement(rows[0]) : null;
  }

  async transition(
    id: string,
    move: { readonly from: AnnouncementStatus; readonly to: AnnouncementStatus },
    fields: {
      readonly scheduledAt?: Date | null;
      readonly sendStartedAt?: Date;
      readonly sentAt?: Date;
      readonly cancelledAt?: Date;
      readonly cancelReason?: AnnouncementCancelReason;
    },
    expectedVersion?: number | null,
  ): Promise<StoredAnnouncement | null> {
    const { rows } = await this.client.query<AnnouncementDbRow>(
      `UPDATE communications.announcement
          SET status = $4,
              scheduled_at = CASE WHEN $5::boolean THEN $6::timestamptz ELSE scheduled_at END,
              send_started_at = COALESCE($7::timestamptz, send_started_at),
              sent_at = COALESCE($8::timestamptz, sent_at),
              cancelled_at = COALESCE($9::timestamptz, cancelled_at),
              cancel_reason = COALESCE($13::text, cancel_reason),
              updated_at = $10, updated_by = $11, version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND status = $3 AND ($12::int IS NULL OR version = $12::int)
       RETURNING ${COLUMNS}`,
      [
        id,
        this.tenantId,
        move.from,
        move.to,
        fields.scheduledAt !== undefined,
        fields.scheduledAt ?? null,
        fields.sendStartedAt ?? null,
        fields.sentAt ?? null,
        fields.cancelledAt ?? null,
        this.clock.now(),
        this.actor,
        expectedVersion ?? null,
        fields.cancelReason ?? null,
      ],
    );
    return rows[0] ? toAnnouncement(rows[0]) : null;
  }

  async markRecipientsResolved(id: string, count: number, at: Date): Promise<void> {
    await this.client.query(
      `UPDATE communications.announcement
          SET recipients_resolved_at = $3, recipient_count = $4, updated_at = $5, updated_by = $6, version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND recipients_resolved_at IS NULL`,
      [id, this.tenantId, at, count, this.clock.now(), this.actor],
    );
  }

  /** The progress mark only (no version change: it is not an edit). */
  async touch(id: string): Promise<void> {
    await this.client.query(`UPDATE communications.announcement SET updated_at = $3 WHERE id = $1 AND tenant_id = $2`, [
      id,
      this.tenantId,
      this.clock.now(),
    ]);
  }

  /** R47: refs only (the decision re-reads the row in its own transaction); never a row stopped past the resume cap (R50 M3). */
  async dueScheduled(now: Date, limit: number): Promise<DueAnnouncementRef[]> {
    const { rows } = await this.client.query<{ id: string; scheduled_at: Date; version: number }>(
      `SELECT id::text, scheduled_at, version FROM communications.announcement
        WHERE tenant_id = $1 AND property_id = $2 AND status = 'scheduled' AND scheduled_at <= $3 AND resume_count <= $5
        ORDER BY scheduled_at, id
        LIMIT $4
        FOR UPDATE SKIP LOCKED`,
      [this.tenantId, this.property(), now, limit, ANNOUNCEMENT_FANOUT_MAX_RESUMES],
    );
    return rows.map((r) => ({ id: r.id, scheduledAt: r.scheduled_at, version: r.version }));
  }

  async staleSending(
    before: Date,
    limit: number,
    maxResumes: number = ANNOUNCEMENT_FANOUT_MAX_RESUMES,
  ): Promise<StaleAnnouncementRef[]> {
    const { rows } = await this.client.query<{
      id: string;
      tenant_id: string;
      property_id: string;
      resume_count: number;
    }>(
      `SELECT id::text, tenant_id::text, property_id::text, resume_count FROM communications.announcement
        WHERE tenant_id = $1 AND property_id = $2 AND status = 'sending' AND updated_at < $3 AND resume_count <= $5
        ORDER BY updated_at, id
        LIMIT $4
        FOR UPDATE SKIP LOCKED`,
      [this.tenantId, this.property(), before, limit, maxResumes],
    );
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      resumeCount: r.resume_count,
    }));
  }

  /** R50 M3: one more resume and the progress mark (no version change: it is not an edit). */
  async recordResume(id: string): Promise<void> {
    await this.client.query(
      `UPDATE communications.announcement SET resume_count = resume_count + 1, updated_at = $3
        WHERE id = $1 AND tenant_id = $2`,
      [id, this.tenantId, this.clock.now()],
    );
  }

  /** R50 M3: past the cap, so neither the resume nor the due read ever picks the row again. */
  async stopResuming(id: string, cap: number): Promise<void> {
    await this.client.query(
      `UPDATE communications.announcement SET resume_count = GREATEST(resume_count, $3::int + 1), updated_at = $4
        WHERE id = $1 AND tenant_id = $2`,
      [id, this.tenantId, cap, this.clock.now()],
    );
  }

  /** R50 m5: a change of the announcement's files (version + 1). */
  async bumpVersion(id: string): Promise<void> {
    await this.client.query(
      `UPDATE communications.announcement SET version = version + 1, updated_at = $3, updated_by = $4
        WHERE id = $1 AND tenant_id = $2`,
      [id, this.tenantId, this.clock.now(), this.actor],
    );
  }

  async titles(ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
    if (ids.length === 0) return new Map();
    const { rows } = await this.client.query<{ id: string; title: string }>(
      `SELECT id::text, title FROM communications.announcement
        WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND ($3::uuid IS NULL OR property_id = $3::uuid)`,
      [[...ids], this.tenantId, this.propertyId],
    );
    return new Map(rows.map((r) => [r.id, r.title] as const));
  }
}

interface AttachmentDbRow {
  id: string;
  announcement_id: string;
  storage_key: string;
  file_name: string;
  content_type: string;
  size_bytes: number;
  confirmed_at: Date | null;
  expired_at: Date | null;
  created_at: Date;
}

const ATTACHMENT_COLUMNS = `id::text, announcement_id::text, storage_key, file_name, content_type, size_bytes, confirmed_at,
  expired_at, created_at`;

function toAttachment(r: AttachmentDbRow): StoredAttachment {
  if (!isAttachmentType(r.content_type)) throw new Error(`attachment ${r.id}: unknown content type`);
  return {
    id: r.id,
    announcementId: r.announcement_id,
    storageKey: r.storage_key,
    fileName: r.file_name,
    contentType: r.content_type,
    sizeBytes: r.size_bytes,
    confirmedAt: r.confirmed_at,
    expiredAt: r.expired_at,
    createdAt: r.created_at,
  };
}

export class PgAnnouncementAttachmentRepository implements AnnouncementAttachmentRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actor: string | null,
    private readonly clock: Clock,
  ) {}

  async insert(row: Omit<StoredAttachment, 'confirmedAt' | 'expiredAt' | 'createdAt'>): Promise<void> {
    if (!this.propertyId) throw new Error('an attachment write needs a property in scope');
    const now = this.clock.now();
    await this.client.query(
      `INSERT INTO communications.announcement_attachment
         (id, tenant_id, property_id, announcement_id, storage_key, file_name, content_type, size_bytes, created_at, updated_at,
          created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, $10)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.announcementId,
        row.storageKey,
        row.fileName,
        row.contentType,
        row.sizeBytes,
        now,
        this.actor,
      ],
    );
  }

  async get(id: string, announcementId: string): Promise<StoredAttachment | null> {
    const { rows } = await this.client.query<AttachmentDbRow>(
      `SELECT ${ATTACHMENT_COLUMNS} FROM communications.announcement_attachment
        WHERE id = $1 AND announcement_id = $2 AND tenant_id = $3`,
      [id, announcementId, this.tenantId],
    );
    return rows[0] ? toAttachment(rows[0]) : null;
  }

  async confirmedOf(announcementIds: readonly string[]): Promise<ReadonlyMap<string, StoredAttachment[]>> {
    const out = new Map<string, StoredAttachment[]>();
    if (announcementIds.length === 0) return out;
    const { rows } = await this.client.query<AttachmentDbRow>(
      `SELECT ${ATTACHMENT_COLUMNS} FROM communications.announcement_attachment
        WHERE tenant_id = $1 AND announcement_id = ANY($2::uuid[]) AND confirmed_at IS NOT NULL
        ORDER BY created_at, id`,
      [this.tenantId, [...announcementIds]],
    );
    for (const r of rows) out.set(r.announcement_id, [...(out.get(r.announcement_id) ?? []), toAttachment(r)]);
    return out;
  }

  async confirm(id: string, at: Date): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE communications.announcement_attachment
          SET confirmed_at = $3, updated_at = $3, updated_by = $4, version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND confirmed_at IS NULL AND expired_at IS NULL`,
      [id, this.tenantId, at, this.actor],
    );
    return (rowCount ?? 0) === 1;
  }

  async pendingCount(announcementId: string): Promise<number> {
    const { rows } = await this.client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.announcement_attachment
        WHERE tenant_id = $1 AND announcement_id = $2 AND confirmed_at IS NULL AND expired_at IS NULL`,
      [this.tenantId, announcementId],
    );
    return rows[0]?.n ?? 0;
  }

  async expiredPending(before: Date, limit: number): Promise<StoredAttachment[]> {
    const { rows } = await this.client.query<AttachmentDbRow>(
      `SELECT ${ATTACHMENT_COLUMNS} FROM communications.announcement_attachment
        WHERE tenant_id = $1 AND ($2::uuid IS NULL OR property_id = $2::uuid)
          AND confirmed_at IS NULL AND expired_at IS NULL AND created_at < $3
        ORDER BY created_at, id
        LIMIT $4`,
      [this.tenantId, this.propertyId, before, limit],
    );
    return rows.map(toAttachment);
  }

  async expire(id: string, at: Date): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE communications.announcement_attachment
          SET expired_at = $3, updated_at = $3, updated_by = $4, version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND confirmed_at IS NULL AND expired_at IS NULL`,
      [id, this.tenantId, at, this.actor],
    );
    return (rowCount ?? 0) === 1;
  }
}

export class PgAnnouncementRecipientRepository implements AnnouncementRecipientRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actor: string | null,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async insertMany(announcementId: string, memberIds: readonly string[]): Promise<number> {
    if (memberIds.length === 0) return 0;
    if (!this.propertyId) throw new Error('a recipient write needs a property in scope');
    const members = [...new Set(memberIds)];
    const { rowCount } = await this.client.query(
      `INSERT INTO communications.announcement_recipient
         (id, tenant_id, property_id, announcement_id, member_id, created_at, updated_at, created_by, updated_by)
       SELECT r.id, $1, $2, $3, r.member_id, $6, $6, $7, $7
         FROM unnest($4::uuid[], $5::uuid[]) AS r (id, member_id)
       ON CONFLICT (tenant_id, announcement_id, member_id) DO NOTHING`,
      [
        this.tenantId,
        this.propertyId,
        announcementId,
        members.map(() => this.ids.next()),
        members,
        this.clock.now(),
        this.actor,
      ],
    );
    return rowCount ?? 0;
  }

  async count(announcementId: string): Promise<number> {
    const { rows } = await this.client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.announcement_recipient WHERE tenant_id = $1 AND announcement_id = $2`,
      [this.tenantId, announcementId],
    );
    return rows[0]?.n ?? 0;
  }

  async pendingPeek(announcementId: string, limit: number): Promise<string[]> {
    const { rows } = await this.client.query<{ member_id: string }>(
      `SELECT member_id::text FROM communications.announcement_recipient
        WHERE tenant_id = $1 AND announcement_id = $2 AND notified_at IS NULL
        ORDER BY member_id
        LIMIT $3`,
      [this.tenantId, announcementId, limit],
    );
    return rows.map((r) => r.member_id);
  }

  async lockPending(announcementId: string, memberIds: readonly string[]): Promise<string[]> {
    if (memberIds.length === 0) return [];
    const { rows } = await this.client.query<{ member_id: string }>(
      `SELECT member_id::text FROM communications.announcement_recipient
        WHERE tenant_id = $1 AND announcement_id = $2 AND member_id = ANY($3::uuid[]) AND notified_at IS NULL
        ORDER BY member_id
        FOR UPDATE SKIP LOCKED`,
      [this.tenantId, announcementId, [...memberIds]],
    );
    return rows.map((r) => r.member_id);
  }

  async markNotified(announcementId: string, memberIds: readonly string[], at: Date): Promise<void> {
    if (memberIds.length === 0) return;
    await this.client.query(
      `UPDATE communications.announcement_recipient
          SET notified_at = $4, updated_at = $4, updated_by = $5, version = version + 1
        WHERE tenant_id = $1 AND announcement_id = $2 AND member_id = ANY($3::uuid[]) AND notified_at IS NULL`,
      [this.tenantId, announcementId, [...memberIds], at, this.actor],
    );
  }

  async pendingCount(announcementId: string): Promise<number> {
    const { rows } = await this.client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.announcement_recipient
        WHERE tenant_id = $1 AND announcement_id = $2 AND notified_at IS NULL`,
      [this.tenantId, announcementId],
    );
    return rows[0]?.n ?? 0;
  }

  /** COM-04 /me: the sending or sent announcements of the members, newest first (UUID v7 ids are time-ordered). */
  async pageForMembers(memberIds: readonly string[], request: PageRequest): Promise<Page<string>> {
    if (memberIds.length === 0) return { items: [], nextCursor: null };
    const { rows } = await this.client.query<{ id: string }>(
      `SELECT DISTINCT r.announcement_id::text AS id FROM communications.announcement_recipient r
         JOIN communications.announcement a ON a.id = r.announcement_id AND a.tenant_id = r.tenant_id
        WHERE r.tenant_id = $1 AND r.member_id = ANY($2::uuid[]) AND a.status IN ('sending', 'sent')
          AND ($3::uuid IS NULL OR r.announcement_id < $3::uuid)
        ORDER BY 1 DESC
        LIMIT $4`,
      [this.tenantId, [...memberIds], request.cursor ?? null, request.limit + 1],
    );
    const items = rows.slice(0, request.limit).map((r) => r.id);
    return { items, nextCursor: rows.length > request.limit ? (items.at(-1) ?? null) : null };
  }

  async isRecipient(announcementId: string, memberIds: readonly string[]): Promise<boolean> {
    if (memberIds.length === 0) return false;
    const { rows } = await this.client.query(
      `SELECT 1 FROM communications.announcement_recipient
        WHERE tenant_id = $1 AND announcement_id = $2 AND member_id = ANY($3::uuid[]) LIMIT 1`,
      [this.tenantId, announcementId, [...memberIds]],
    );
    return rows.length > 0;
  }
}

/** One announcement transaction (ADR-0004): the RLS context of its scope, the communications schema only. */
export class PgCommunicationsAnnouncementUnitOfWork implements CommunicationsAnnouncementUnitOfWork {
  constructor(private readonly d: CommunicationsInfraDeps) {}

  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsAnnouncementTx) => Promise<T>): Promise<T> {
    const tenantId = scope.tenantId;
    if (!tenantId) return Promise.reject(new Error('an announcement transaction needs a tenant'));
    const actor = scope.userId ?? null;
    const propertyId = scope.propertyId ?? null;
    const now = () => this.d.clock.now();
    return withRequestTransaction(this.d.pool, { tenantId, propertyId, userId: actor }, ({ client, db }) => {
      const settings = communicationsSettingsTx(client, tenantId, propertyId, actor, this.d);
      return fn({
        announcements: new PgAnnouncementRepository(client, tenantId, propertyId, actor, this.d.clock),
        announcementAttachments: new PgAnnouncementAttachmentRepository(
          client,
          tenantId,
          propertyId,
          actor,
          this.d.clock,
        ),
        announcementRecipients: new PgAnnouncementRecipientRepository(
          client,
          tenantId,
          propertyId,
          actor,
          this.d.ids,
          this.d.clock,
        ),
        notifications: new PgNotificationRepository(client, tenantId),
        messages: new PgMessageRepository(client, tenantId, now),
        inApp: new PgInAppItemRepository(client, tenantId, now),
        templates: new DrizzleNotificationTemplateRepository(db, propertyId, actor, this.d.clock),
        whatsappMappings: new DrizzleWhatsAppMappingRepository(db, actor),
        quietHoursBypass: settings.quietHoursBypass,
        revisionTexts: new PgTemplateRevisionReader(client),
        preferences: settings.preferences,
        consent: settings.consent,
        channelSettings: settings.channelSettings,
        inbox: settings.inbox,
        outbox: settings.outbox,
        audit: new PgAuditRecorder(client, this.d),
        idempotency: new PgIdempotencyLedger(client, {
          schema: COMMUNICATIONS_SCHEMA,
          retentionMs: COMMUNICATIONS_IDEMPOTENCY_RETENTION_MS,
          pendingLeaseMs: COMMUNICATIONS_PENDING_CLAIM_LEASE_MS,
        }),
      });
    });
  }
}
