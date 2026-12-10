import type {
  NotificationTemplateRevisionRepository,
  NotificationTemplateRepository,
  StoredTemplate,
  StoredWhatsAppMapping,
  TemplateContentRow,
  TemplateRevision,
  WhatsAppMappingRepository,
} from '@propsquare/application-communications';
import type { ChannelKind, NotificationTemplate, WhatsAppApprovalStatus } from '@propsquare/domain-communications';
import type { Clock } from '@propsquare/shared-kernel';
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { notificationTemplate as nt, notificationTemplateRevision as ntr, whatsappTemplate as wt } from './schema';

type Db = NodePgDatabase;

const toTemplate = (r: typeof nt.$inferSelect): StoredTemplate => ({
  id: r.id,
  tenantId: r.tenantId,
  propertyId: r.propertyId,
  templateKey: r.templateKey,
  channel: r.channel as ChannelKind,
  language: r.language,
  subject: r.subject,
  body: r.body,
  whatsappTemplateId: r.whatsappTemplateId,
  version: r.version,
  updatedAt: r.updatedAt,
  deletedAt: r.deletedAt,
});

const toMapping = (r: typeof wt.$inferSelect): StoredWhatsAppMapping => ({
  id: r.id,
  tenantId: r.tenantId,
  templateKey: r.templateKey,
  provider: 'touchbaze',
  providerTemplateName: r.providerTemplateName,
  language: r.language,
  variables: [...r.variables],
  bodyPreview: r.bodyPreview,
  approvalStatus: r.approvalStatus as WhatsAppApprovalStatus,
  statusSyncedAt: r.statusSyncedAt,
  version: r.version,
  updatedAt: r.updatedAt,
});

/**
 * COM-05: the templates of one transaction. RLS (0115) already limits rows to the platform defaults and the tenant's own; with a
 * property in scope the reads are also narrowed here, so a tenant-wide transaction never mixes another property's overrides in.
 */
export class DrizzleNotificationTemplateRepository implements NotificationTemplateRepository {
  constructor(
    private readonly db: Db,
    private readonly propertyId: string | null,
    private readonly actorUserId: string | null,
    private readonly clock: Clock,
  ) {}

  private scope(): SQL[] {
    const conds: SQL[] = [isNull(nt.deletedAt)];
    if (this.propertyId) conds.push(or(isNull(nt.tenantId), eq(nt.propertyId, this.propertyId)) as SQL);
    return conds;
  }

  async listVisible(filter: { templateKey?: string; channel?: ChannelKind } = {}): Promise<StoredTemplate[]> {
    const conds = this.scope();
    if (filter.templateKey) conds.push(eq(nt.templateKey, filter.templateKey));
    if (filter.channel) conds.push(eq(nt.channel, filter.channel));
    const rows = await this.db
      .select()
      .from(nt)
      .where(and(...conds))
      .orderBy(asc(nt.templateKey), asc(nt.channel), asc(nt.language), asc(nt.id));
    return rows.map(toTemplate);
  }

  /**
   * `forUpdate` locks a tenant's own row. A platform default is never locked: FOR UPDATE applies the UPDATE policy, which a
   * tenant does not pass for platform rows (0115), and a tenant never changes a default anyway (an edit inserts the override,
   * whose unique index decides a race).
   */
  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<StoredTemplate | null> {
    const q = () =>
      this.db
        .select()
        .from(nt)
        .where(and(eq(nt.id, id), ...this.scope()));
    const [r] = await q();
    if (!r || !opts.forUpdate || r.tenantId === null) return r ? toTemplate(r) : null;
    const [locked] = await q().for('update');
    return locked ? toTemplate(locked) : null;
  }

  async findOverride(
    templateKey: string,
    channel: ChannelKind,
    language: string,
    opts: { forUpdate?: boolean } = {},
  ): Promise<StoredTemplate | null> {
    if (!this.propertyId) return null;
    const q = this.db
      .select()
      .from(nt)
      .where(
        and(
          eq(nt.propertyId, this.propertyId),
          eq(nt.templateKey, templateKey),
          eq(nt.channel, channel),
          eq(nt.language, language),
          isNull(nt.deletedAt),
        ),
      );
    const [r] = opts.forUpdate ? await q.for('update') : await q;
    return r ? toTemplate(r) : null;
  }

  async insertOverride(row: NotificationTemplate): Promise<boolean> {
    const now = this.clock.now();
    const inserted = await this.db
      .insert(nt)
      .values({
        id: row.id,
        tenantId: row.tenantId,
        propertyId: row.propertyId,
        templateKey: row.templateKey,
        channel: row.channel,
        language: row.language,
        subject: row.subject,
        body: row.body,
        whatsappTemplateId: row.whatsappTemplateId,
        version: row.version,
        createdAt: now,
        updatedAt: now,
        createdBy: this.actorUserId,
        updatedBy: this.actorUserId,
      })
      // The partial unique index of 0115: a concurrent override of the same key loses here (the caller answers 409).
      .onConflictDoNothing()
      .returning({ id: nt.id });
    return inserted.length === 1;
  }

  async update(id: string, content: TemplateContentRow, expectedVersion: number): Promise<StoredTemplate | null> {
    const [r] = await this.db
      .update(nt)
      .set({
        subject: content.subject,
        body: content.body,
        whatsappTemplateId: content.whatsappTemplateId,
        version: sql`${nt.version} + 1`,
        updatedAt: this.clock.now(),
        updatedBy: this.actorUserId,
      })
      .where(and(eq(nt.id, id), eq(nt.version, expectedVersion), ...this.scope()))
      .returning();
    return r ? toTemplate(r) : null;
  }

  async softDelete(id: string, expectedVersion: number, at: Date): Promise<boolean> {
    const rows = await this.db
      .update(nt)
      .set({ deletedAt: at, updatedAt: at, updatedBy: this.actorUserId, version: sql`${nt.version} + 1` })
      .where(and(eq(nt.id, id), eq(nt.version, expectedVersion), ...this.scope()))
      .returning({ id: nt.id });
    return rows.length === 1;
  }
}

/** COM-15: the platform WhatsApp mappings; status changes succeed only in platform scope (0115 policies). */
export class DrizzleWhatsAppMappingRepository implements WhatsAppMappingRepository {
  constructor(
    private readonly db: Db,
    private readonly actorUserId: string | null,
  ) {}

  async list(): Promise<StoredWhatsAppMapping[]> {
    const rows = await this.db
      .select()
      .from(wt)
      .where(isNull(wt.deletedAt))
      .orderBy(asc(wt.templateKey), asc(wt.providerTemplateName), asc(wt.language));
    return rows.map(toMapping);
  }

  async getMany(ids: readonly string[]): Promise<StoredWhatsAppMapping[]> {
    if (ids.length === 0) return [];
    const rows = await this.db
      .select()
      .from(wt)
      .where(and(inArray(wt.id, [...ids]), isNull(wt.deletedAt)));
    return rows.map(toMapping);
  }

  async setStatus(
    id: string,
    status: WhatsAppApprovalStatus,
    syncedAt: Date,
    expectedVersion: number,
  ): Promise<boolean> {
    const rows = await this.db
      .update(wt)
      .set({
        approvalStatus: status,
        statusSyncedAt: syncedAt,
        updatedAt: syncedAt,
        updatedBy: this.actorUserId,
        version: sql`${wt.version} + 1`,
      })
      .where(and(eq(wt.id, id), eq(wt.version, expectedVersion), isNull(wt.deletedAt)))
      .returning({ id: wt.id });
    return rows.length === 1;
  }
}

/** OQ-349 (owner ruling R7): appends one revision in the transaction of the change; there is no update or delete. */
export class DrizzleTemplateRevisionRepository implements NotificationTemplateRevisionRepository {
  constructor(
    private readonly db: Db,
    private readonly actorUserId: string | null,
    private readonly clock: Clock,
  ) {}

  async append(r: TemplateRevision): Promise<void> {
    const now = this.clock.now();
    await this.db.insert(ntr).values({
      id: r.id,
      tenantId: r.tenantId,
      propertyId: r.propertyId,
      templateId: r.templateId,
      templateVersion: r.templateVersion,
      templateKey: r.templateKey,
      channel: r.channel,
      language: r.language,
      subject: r.subject,
      body: r.body,
      whatsappTemplateId: r.whatsappTemplateId,
      change: r.change,
      createdAt: now,
      updatedAt: now,
      createdBy: this.actorUserId,
      updatedBy: this.actorUserId,
    });
  }
}
