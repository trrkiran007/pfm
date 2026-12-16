import type {
  ChannelConsentRepository,
  CommunicationsInbox,
  CommunicationsScope,
  CommunicationsSettingsTx,
  CommunicationsSettingsUnitOfWork,
  ConsentAppend,
  NotificationPreferenceRepository,
  PropertyChannelSettingRepository,
  MovedHold,
  QuietHoldRelease,
  QuietHoldRepository,
  QuietHoursBypassReader,
  RecipientRef,
  StoredChannelSetting,
  StoredPreferenceSet,
  UsageAlertMarker,
  UsageRepository,
} from '@propsquare/application-communications';
import type { EventOutbox, OutboxEvent } from '@propsquare/application-kernel';
import type {
  ChannelKind,
  ConsentRecord,
  NotificationType,
  PreferenceEntry,
  QuietHoursBypass,
  QuietHoursSetting,
} from '@propsquare/domain-communications';
import { PgAuditRecorder } from '@propsquare/infrastructure-audit';
import { appendOutboxEvent, withRequestTransaction, type PoolClient } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { COMMUNICATIONS_SCHEMA } from './schema';
import type { CommunicationsInfraDeps } from './unit-of-work';

/**
 * I7 slice 2 (COM-06, COM-08, BR-COM-06, OQ-329, OQ-330, OQ-336): the adapters of preferences, consent, property channel settings,
 * metering and the communications inbox. Migrations 0118 and 0119 are authoritative. Every query runs in the caller's transaction
 * with its RLS context; tenant and property come from that context (the WITH CHECK of the policies refuses anything else).
 */

const recipientArgs = (r: RecipientRef) => [r.kind, r.id] as const;

export class PgNotificationPreferenceRepository implements NotificationPreferenceRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly actor: string | null,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  /** R25 m1: the entries of every recipient in one read (no lock), keyed `kind:id`; an empty list for one with none. */
  async entriesOf(recipients: readonly RecipientRef[]): Promise<ReadonlyMap<string, readonly PreferenceEntry[]>> {
    const out = new Map<string, PreferenceEntry[]>(recipients.map((r) => [`${r.kind}:${r.id}`, []]));
    if (recipients.length === 0) return out;
    const { rows } = await this.client.query<{
      recipient_kind: string;
      recipient_id: string;
      notification_type: string;
      channel: string;
      enabled: boolean;
    }>(
      `SELECT p.recipient_kind, p.recipient_id::text AS recipient_id, p.notification_type, p.channel, p.enabled
         FROM communications.notification_preference p
         JOIN unnest($1::text[], $2::uuid[]) AS r(kind, id) ON p.recipient_kind = r.kind AND p.recipient_id = r.id
        WHERE p.deleted_at IS NULL
        ORDER BY p.created_at, p.id`,
      [recipients.map((r) => r.kind), recipients.map((r) => r.id)],
    );
    for (const r of rows)
      out.get(`${r.recipient_kind}:${r.recipient_id}`)?.push({
        type: r.notification_type as NotificationType,
        channel: r.channel as PreferenceEntry['channel'],
        enabled: r.enabled,
      });
    return out;
  }

  async get(recipient: RecipientRef, opts: { forUpdate?: boolean } = {}): Promise<StoredPreferenceSet | null> {
    const { rows } = await this.client.query<{
      notification_type: string;
      channel: string;
      enabled: boolean;
      version: number;
      updated_at: Date;
      mirrored_member_version: number | null;
      direct_edited_at: Date | null;
    }>(
      `SELECT notification_type, channel, enabled, version, updated_at, mirrored_member_version, direct_edited_at
         FROM communications.notification_preference
        WHERE recipient_kind = $1 AND recipient_id = $2 AND deleted_at IS NULL
        ORDER BY created_at, id${opts.forUpdate ? ' FOR UPDATE' : ''}`,
      [...recipientArgs(recipient)],
    );
    if (rows.length === 0) return null;
    return {
      entries: rows.map((r) => ({
        type: r.notification_type as NotificationType,
        channel: r.channel as PreferenceEntry['channel'],
        enabled: r.enabled,
      })),
      version: Math.max(...rows.map((r) => r.version)),
      updatedAt: new Date(Math.max(...rows.map((r) => r.updated_at.getTime()))),
      mirroredMemberVersion: rows.reduce<number | null>(
        (m, r) => (r.mirrored_member_version === null ? m : Math.max(m ?? 0, r.mirrored_member_version)),
        null,
      ),
      // R16 (OQ-361): every row of a directly saved set carries the stamp; the latest one is answered.
      directEditedAt: rows.reduce<Date | null>(
        (m, r) => (r.direct_edited_at === null || (m !== null && m >= r.direct_edited_at) ? m : r.direct_edited_at),
        null,
      ),
    };
  }

  private async upsert(
    recipient: RecipientRef,
    propertyId: string | null,
    entries: readonly PreferenceEntry[],
    version: number,
    mirrored: number | null,
    directEditedAt: Date | null,
    onConflict: 'revive' | 'update',
  ): Promise<number> {
    const now = this.clock.now();
    const ids = entries.map(() => this.ids.next());
    const { rowCount } = await this.client.query(
      `INSERT INTO communications.notification_preference
         (id, tenant_id, property_id, recipient_kind, recipient_id, notification_type, channel, enabled,
          mirrored_member_version, direct_edited_at, created_at, updated_at, created_by, updated_by, version)
       SELECT e.id, $1, $2, $3, $4, e.type, e.channel, e.enabled, $5, $13, $6, $6, $7, $7, $8
         FROM unnest($9::uuid[], $10::text[], $11::text[], $12::boolean[]) AS e(id, type, channel, enabled)
       ON CONFLICT (tenant_id, recipient_kind, recipient_id, notification_type, channel) DO UPDATE
         SET enabled = EXCLUDED.enabled, mirrored_member_version = EXCLUDED.mirrored_member_version,
             direct_edited_at = EXCLUDED.direct_edited_at, updated_at = EXCLUDED.updated_at,
             updated_by = EXCLUDED.updated_by, ${
               onConflict === 'revive'
                 ? // R14 m5: a first write over a soft-deleted set revives its rows (their version keeps increasing).
                   `deleted_at = NULL, version = communications.notification_preference.version + 1
         WHERE communications.notification_preference.deleted_at IS NOT NULL`
                 : 'version = EXCLUDED.version'
             }`,
      [
        this.tenantId,
        propertyId,
        recipient.kind,
        recipient.id,
        mirrored,
        now,
        this.actor,
        version,
        ids,
        entries.map((e) => e.type),
        entries.map((e) => e.channel),
        entries.map((e) => e.enabled),
        directEditedAt,
      ],
    );
    return rowCount ?? 0;
  }

  async insert(
    recipient: RecipientRef,
    propertyId: string | null,
    entries: readonly PreferenceEntry[],
    mirroredMemberVersion: number | null,
    directEditedAt: Date | null,
  ): Promise<boolean> {
    // The first write of a recipient: serialised per recipient so two first writes never interleave their rows.
    await this.client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `communications-preferences:${this.tenantId}:${recipient.kind}:${recipient.id}`,
    ]);
    const existing = await this.client.query(
      `SELECT 1 FROM communications.notification_preference
        WHERE recipient_kind = $1 AND recipient_id = $2 AND deleted_at IS NULL LIMIT 1`,
      [...recipientArgs(recipient)],
    );
    if (existing.rows.length > 0) return false;
    const n = await this.upsert(recipient, propertyId, entries, 1, mirroredMemberVersion, directEditedAt, 'revive');
    return n === entries.length;
  }

  async replace(
    recipient: RecipientRef,
    propertyId: string | null,
    entries: readonly PreferenceEntry[],
    expectedVersion: number,
    mirroredMemberVersion: number | null,
    directEditedAt: Date | null,
  ): Promise<boolean> {
    const { rows } = await this.client.query<{ v: number | null }>(
      `SELECT max(version)::int AS v FROM communications.notification_preference
        WHERE recipient_kind = $1 AND recipient_id = $2 AND deleted_at IS NULL`,
      [...recipientArgs(recipient)],
    );
    if ((rows[0]?.v ?? null) !== expectedVersion) return false;
    await this.upsert(
      recipient,
      propertyId,
      entries,
      expectedVersion + 1,
      mirroredMemberVersion,
      directEditedAt,
      'update',
    );
    return true;
  }
}

export class PgChannelConsentRepository implements ChannelConsentRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly actor: string | null,
  ) {}

  async append(r: ConsentAppend): Promise<void> {
    await this.client.query(
      `INSERT INTO communications.channel_consent
         (id, tenant_id, property_id, recipient_kind, recipient_id, channel, action, consented_at, source, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [
        r.id,
        this.tenantId,
        r.propertyId,
        r.recipient.kind,
        r.recipient.id,
        r.channel,
        r.action,
        r.at,
        r.source,
        this.actor,
      ],
    );
  }

  async history(recipient: RecipientRef, channel: 'whatsapp'): Promise<ConsentRecord[]> {
    const { rows } = await this.client.query<{ action: ConsentRecord['action']; consented_at: Date }>(
      `SELECT action, consented_at FROM communications.channel_consent
        WHERE recipient_kind = $1 AND recipient_id = $2 AND channel = $3
        ORDER BY consented_at, created_at, id`,
      [...recipientArgs(recipient), channel],
    );
    return rows.map((r) => ({ action: r.action, at: r.consented_at }));
  }

  async consented(recipients: readonly RecipientRef[], channel: 'whatsapp'): Promise<ReadonlySet<string>> {
    if (recipients.length === 0) return new Set();
    const { rows } = await this.client.query<{ recipient_kind: string; recipient_id: string; action: string }>(
      `SELECT DISTINCT ON (recipient_kind, recipient_id) recipient_kind, recipient_id, action
         FROM communications.channel_consent
        WHERE channel = $1 AND (recipient_kind, recipient_id) IN (SELECT * FROM unnest($2::text[], $3::uuid[]))
        ORDER BY recipient_kind, recipient_id, consented_at DESC, created_at DESC, id DESC`,
      [channel, recipients.map((r) => r.kind), recipients.map((r) => r.id)],
    );
    // I7 slice 9 (finding F1): the recipient ids (UUID v7, unique across members and users), as every caller looks them up.
    return new Set(rows.filter((r) => r.action === 'granted').map((r) => r.recipient_id));
  }
}

interface ChannelSettingRow {
  id: string;
  enabled_channels: string[];
  version: number;
  updated_at: Date;
  quiet_hours_enabled: boolean;
  quiet_hours_start: string;
  quiet_hours_end: string;
}
const settingOf = (r: ChannelSettingRow): StoredChannelSetting => ({
  id: r.id,
  enabledChannels: r.enabled_channels as ChannelKind[],
  version: r.version,
  updatedAt: r.updated_at,
  quietHours: { enabled: r.quiet_hours_enabled, start: r.quiet_hours_start, end: r.quiet_hours_end },
});
const SETTING_COLUMNS =
  'id, enabled_channels, version, updated_at, quiet_hours_enabled, quiet_hours_start, quiet_hours_end';

/**
 * COM-08: the row of the property in the transaction's RLS context (the scope always names one). I7 slice 8 (COM-09): the quiet
 * hours are columns of the same row (migration 0143), read always and written only when given (otherwise the column default on
 * insert, kept on update).
 */
export class PgPropertyChannelSettingRepository implements PropertyChannelSettingRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actor: string | null,
    private readonly clock: Clock,
  ) {}

  private property(): string {
    if (!this.propertyId) throw new Error('communication settings need a property in scope');
    return this.propertyId;
  }

  async get(opts: { forUpdate?: boolean; forShare?: boolean } = {}): Promise<StoredChannelSetting | null> {
    // R56.2: FOR SHARE (intake and the fan-out with quiet hours on) makes a window PUT (FOR UPDATE) wait for their holds.
    const lock = opts.forUpdate ? ' FOR UPDATE' : opts.forShare ? ' FOR SHARE' : '';
    const { rows } = await this.client.query<ChannelSettingRow>(
      `SELECT ${SETTING_COLUMNS} FROM communications.property_channel_setting
        WHERE property_id = $1 AND deleted_at IS NULL${lock}`,
      [this.property()],
    );
    return rows[0] ? settingOf(rows[0]) : null;
  }

  async insert(
    id: string,
    enabledChannels: readonly ChannelKind[],
    quietHours?: QuietHoursSetting,
  ): Promise<StoredChannelSetting | null> {
    const now = this.clock.now();
    const { rows } = await this.client.query<ChannelSettingRow>(
      `INSERT INTO communications.property_channel_setting
         (id, tenant_id, property_id, enabled_channels, created_at, updated_at, created_by, updated_by,
          quiet_hours_enabled, quiet_hours_start, quiet_hours_end)
       VALUES ($1, $2, $3, $4, $5, $5, $6, $6, COALESCE($7, false), COALESCE($8, '22:00'), COALESCE($9, '07:00'))
       ON CONFLICT (tenant_id, property_id) DO NOTHING
       RETURNING ${SETTING_COLUMNS}`,
      [
        id,
        this.tenantId,
        this.property(),
        [...enabledChannels],
        now,
        this.actor,
        quietHours?.enabled ?? null,
        quietHours?.start ?? null,
        quietHours?.end ?? null,
      ],
    );
    return rows[0] ? settingOf(rows[0]) : null;
  }

  async update(
    id: string,
    enabledChannels: readonly ChannelKind[],
    expectedVersion: number,
    quietHours?: QuietHoursSetting,
  ): Promise<StoredChannelSetting | null> {
    const { rows } = await this.client.query<ChannelSettingRow>(
      `UPDATE communications.property_channel_setting
          SET enabled_channels = $2, version = version + 1, updated_at = $3, updated_by = $4,
              quiet_hours_enabled = COALESCE($6, quiet_hours_enabled),
              quiet_hours_start = COALESCE($7, quiet_hours_start),
              quiet_hours_end = COALESCE($8, quiet_hours_end)
        WHERE id = $1 AND version = $5 AND deleted_at IS NULL
        RETURNING ${SETTING_COLUMNS}`,
      [
        id,
        [...enabledChannels],
        this.clock.now(),
        this.actor,
        expectedVersion,
        quietHours?.enabled ?? null,
        quietHours?.start ?? null,
        quietHours?.end ?? null,
      ],
    );
    return rows[0] ? settingOf(rows[0]) : null;
  }
}

/** OQ-325: the stored quiet-hours bypass list the tenant sees (the platform rows of 0143 and any of its own). */
export class PgQuietHoursBypassReader implements QuietHoursBypassReader {
  constructor(private readonly client: PoolClient) {}

  /**
   * R56: read under a savepoint, so a failed read (a lock timeout, a cancelled statement) throws without aborting the caller's
   * transaction; the application counts it and holds nothing.
   */
  async get(): Promise<QuietHoursBypass> {
    await this.client.query('SAVEPOINT quiet_hours_bypass_read');
    let rows: { notification_type: string | null; template_key: string | null }[];
    try {
      ({ rows } = await this.client.query<{ notification_type: string | null; template_key: string | null }>(
        `SELECT notification_type, template_key FROM communications.quiet_hours_bypass
          WHERE deleted_at IS NULL ORDER BY notification_type NULLS LAST, template_key NULLS LAST`,
      ));
    } catch (error) {
      await this.client.query('ROLLBACK TO SAVEPOINT quiet_hours_bypass_read');
      throw error;
    }
    await this.client.query('RELEASE SAVEPOINT quiet_hours_bypass_read');
    return {
      notificationTypes: rows.flatMap((r) => (r.notification_type ? [r.notification_type as NotificationType] : [])),
      templateKeys: rows.flatMap((r) => (r.template_key ? [r.template_key] : [])),
    };
  }
}

/**
 * COM-09 (ADR-0018 Addendum G, OQ-451, OQ-452): the quiet-hours holds of queued messages. A hold moves not_before to the end of
 * the window and clears the lease (no attempt spent). A release makes the still-held messages due now and clears the mark.
 * R67 (T-n2): each write names the transaction's tenant explicitly beside RLS (defence in depth).
 */
export class PgQuietHoldRepository implements QuietHoldRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly clock: Clock,
  ) {}

  async hold(messageId: string, until: Date): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE communications.message
          SET not_before = $2, held_for = 'quiet_hours', claimed_until = NULL, updated_at = $3, version = version + 1
        WHERE id = $1 AND status = 'queued' AND tenant_id = platform.current_tenant_id()`,
      [messageId, until, this.clock.now()],
    );
    return (rowCount ?? 0) > 0;
  }

  async release(now: Date, which: QuietHoldRelease): Promise<number> {
    return (await this.move(now, which, null)).length;
  }

  /**
   * R54: one UPDATE. The queued messages still held past `now` (of one property, of the tenant, or of the properties whose quiet
   * hours are not enabled) move to `until`, still held; with `until` null they are freed (due at `now`, mark cleared). A row
   * whose not_before would not change is left alone, so a repeated move writes and returns nothing.
   */
  async move(now: Date, which: QuietHoldRelease, until: Date | null): Promise<readonly MovedHold[]> {
    const scope =
      which.kind === 'property'
        ? { sql: 'AND m.property_id = $4', params: [which.propertyId] }
        : which.kind === 'not_enabled'
          ? {
              sql: `AND NOT EXISTS (SELECT 1 FROM communications.property_channel_setting s
                                     WHERE s.tenant_id = m.tenant_id AND s.property_id = m.property_id
                                       AND s.deleted_at IS NULL AND s.quiet_hours_enabled)`,
              params: [],
            }
          : { sql: '', params: [] };
    const { rows } = await this.client.query<{
      id: string;
      property_id: string | null;
      channel: string;
      not_before: Date;
    }>(
      `UPDATE communications.message m
          SET not_before = COALESCE($3::timestamptz, $1::timestamptz),
              held_for = CASE WHEN $3::timestamptz IS NULL THEN NULL ELSE 'quiet_hours' END,
              updated_at = $2, version = m.version + 1
        WHERE m.tenant_id = platform.current_tenant_id()
          AND m.held_for = 'quiet_hours' AND m.status = 'queued' AND m.not_before > $1
          AND m.not_before IS DISTINCT FROM COALESCE($3::timestamptz, $1::timestamptz) ${scope.sql}
        RETURNING m.id::text AS id, m.property_id::text AS property_id, m.channel, m.not_before`,
      [now, this.clock.now(), until, ...scope.params],
    );
    return rows.map((r) => ({ id: r.id, propertyId: r.property_id, channel: r.channel, notBefore: r.not_before }));
  }
}

export class PgUsageRepository implements UsageRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly ids: IdGenerator,
    private readonly clock: Clock,
  ) {}

  async increment(usageMonth: string, channel: ChannelKind, by: number): Promise<void> {
    await this.client.query(
      `INSERT INTO communications.usage_counter (id, tenant_id, usage_month, channel, count, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (tenant_id, usage_month, channel)
       DO UPDATE SET count = communications.usage_counter.count + EXCLUDED.count,
                     version = communications.usage_counter.version + 1, updated_at = EXCLUDED.updated_at`,
      [this.ids.next(), this.tenantId, usageMonth, channel, by, this.clock.now()],
    );
  }

  async counts(usageMonth: string): Promise<ReadonlyMap<ChannelKind, number>> {
    const { rows } = await this.client.query<{ channel: ChannelKind; count: string }>(
      `SELECT channel, count FROM communications.usage_counter WHERE usage_month = $1`,
      [usageMonth],
    );
    return new Map(rows.map((r) => [r.channel, Number(r.count)]));
  }

  async alert(usageMonth: string): Promise<UsageAlertMarker | null> {
    const { rows } = await this.client.query<{
      id: string;
      usage_month: string;
      limit_count: string;
      total_at_alert: string;
      alerted_at: Date;
    }>(
      `SELECT id, usage_month, limit_count, total_at_alert, alerted_at FROM communications.usage_alert WHERE usage_month = $1`,
      [usageMonth],
    );
    const r = rows[0];
    return r
      ? {
          id: r.id,
          usageMonth: r.usage_month,
          limit: Number(r.limit_count),
          totalAtAlert: Number(r.total_at_alert),
          alertedAt: r.alerted_at,
        }
      : null;
  }

  async insertAlert(m: UsageAlertMarker): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `INSERT INTO communications.usage_alert (id, tenant_id, usage_month, limit_count, total_at_alert, alerted_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, usage_month) DO NOTHING`,
      [m.id, this.tenantId, m.usageMonth, m.limit, m.totalAtAlert, m.alertedAt],
    );
    return (rowCount ?? 0) === 1;
  }
}

export class PgCommunicationsInbox implements CommunicationsInbox {
  constructor(private readonly client: PoolClient) {}

  async seen(consumer: string, eventId: string): Promise<boolean> {
    const { rows } = await this.client.query(
      `SELECT 1 FROM communications.inbox_event WHERE consumer = $1 AND event_id = $2`,
      [consumer, eventId],
    );
    return rows.length > 0;
  }

  async record(consumer: string, eventId: string, tenantId: string): Promise<void> {
    await this.client.query(
      `INSERT INTO communications.inbox_event (consumer, event_id, tenant_id) VALUES ($1, $2, $3)
       ON CONFLICT (consumer, event_id) DO NOTHING`,
      [consumer, eventId, tenantId],
    );
  }
}

class CommunicationsOutbox implements EventOutbox {
  constructor(
    private readonly client: PoolClient,
    private readonly deps: { ids: IdGenerator; clock: Clock },
  ) {}

  async append(event: OutboxEvent): Promise<void> {
    await appendOutboxEvent(this.client, COMMUNICATIONS_SCHEMA, event, this.deps);
  }
}

/**
 * The settings unit of work (I7 slice 2): one transaction in the `communications` schema with the RLS context of its scope. A
 * scope without a tenant is refused (every settings row is a tenant's).
 */
export class PgCommunicationsSettingsUnitOfWork implements CommunicationsSettingsUnitOfWork {
  constructor(private readonly d: CommunicationsInfraDeps) {}

  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsSettingsTx) => Promise<T>): Promise<T> {
    const tenantId = scope.tenantId;
    if (!tenantId) return Promise.reject(new Error('a communications settings transaction needs a tenant'));
    const actor = scope.userId ?? null;
    const propertyId = scope.propertyId ?? null;
    return withRequestTransaction(this.d.pool, { tenantId, propertyId, userId: actor }, ({ client }) =>
      fn(communicationsSettingsTx(client, tenantId, propertyId, actor, this.d)),
    );
  }
}

/** The settings adapters on one transaction (shared with the I7 slice 3 delivery unit of work). */
export function communicationsSettingsTx(
  client: PoolClient,
  tenantId: string,
  propertyId: string | null,
  actor: string | null,
  d: CommunicationsInfraDeps,
): CommunicationsSettingsTx {
  return {
    preferences: new PgNotificationPreferenceRepository(client, tenantId, actor, d.ids, d.clock),
    consent: new PgChannelConsentRepository(client, tenantId, actor),
    channelSettings: new PgPropertyChannelSettingRepository(client, tenantId, propertyId, actor, d.clock),
    usage: new PgUsageRepository(client, tenantId, d.ids, d.clock),
    inbox: new PgCommunicationsInbox(client),
    outbox: new CommunicationsOutbox(client, d),
    audit: new PgAuditRecorder(client, d),
    quietHoursBypass: new PgQuietHoursBypassReader(client),
    quietHolds: new PgQuietHoldRepository(client, d.clock),
  };
}
