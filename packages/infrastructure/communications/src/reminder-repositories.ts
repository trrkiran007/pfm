import type {
  CommunicationsReminderTx,
  CommunicationsReminderUnitOfWork,
  CommunicationsScope,
  NotificationRuleRepository,
  NotificationRuleValue,
  ReminderOccurrenceRepository,
  ReminderRunRecordOutcome,
  ReminderRunRepository,
  ReminderRunRow,
  ReminderRunState,
  StoredNotificationRule,
} from '@propsquare/application-communications';
import type { ChannelKind } from '@propsquare/domain-communications';
import { withRequestTransaction, type PoolClient } from '@propsquare/platform';
import type { Clock } from '@propsquare/shared-kernel';
import { communicationsSettingsTx } from './settings-repositories';
import type { CommunicationsInfraDeps } from './unit-of-work';

/**
 * I7 slice 6 (COM-03, BR-COM-02, BR-COM-03): the adapters of the dues reminders. Migrations 0135 and 0137 are authoritative. Every query
 * runs in the caller's transaction with its RLS context; tenant and property come from that context (the WITH CHECK of the
 * policies refuses anything else), and the explicit tenant filters repeat it (defence in depth, ADR-0004).
 */

/** The id of the stored BRD schedule (migration 0135). */
export const PLATFORM_DUES_REMINDER_RULE_ID = '01936f00-0135-7000-8001-000000000001';

interface RuleDbRow {
  id: string;
  tenant_id: string | null;
  property_id: string | null;
  kind: 'dues_reminder';
  offsets_days: number[];
  send_time_minutes: number;
  channels: string[];
  enabled: boolean;
  version: number;
  updated_at: Date;
}

const RULE_COLUMNS = `id::text, tenant_id::text, property_id::text, kind, offsets_days, send_time_minutes, channels, enabled,
  version, updated_at`;

const toRule = (r: RuleDbRow): StoredNotificationRule => ({
  id: r.id,
  tenantId: r.tenant_id,
  propertyId: r.property_id,
  kind: r.kind,
  offsetsDays: r.offsets_days,
  sendTimeMinutes: r.send_time_minutes,
  channels: r.channels as ChannelKind[],
  enabled: r.enabled,
  version: r.version,
  updatedAt: r.updated_at,
});

export class PgNotificationRuleRepository implements NotificationRuleRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actor: string | null,
    private readonly clock: Clock,
  ) {}

  /** The default and the own rule of the property in scope (RLS narrows a property-scoped transaction to its own). */
  async listVisible(kind: 'dues_reminder'): Promise<StoredNotificationRule[]> {
    const { rows } = await this.client.query<RuleDbRow>(
      `SELECT ${RULE_COLUMNS} FROM communications.notification_rule
        WHERE kind = $1 AND deleted_at IS NULL
          AND (tenant_id IS NULL OR (tenant_id = $2 AND ($3::uuid IS NULL OR property_id = $3::uuid)))
        ORDER BY tenant_id NULLS FIRST, id`,
      [kind, this.tenantId, this.propertyId],
    );
    return rows.map(toRule);
  }

  /**
   * A row lock needs the UPDATE policy too, which a tenant never has on the platform default: the default is read unlocked (it
   * changes only by migration; overriding it is guarded by the unique key), the tenant's own rule is re-read `FOR UPDATE`.
   */
  async get(id: string, opts: { readonly forUpdate?: boolean } = {}): Promise<StoredNotificationRule | null> {
    const read = async (lock: boolean) =>
      (
        await this.client.query<RuleDbRow>(
          `SELECT ${RULE_COLUMNS} FROM communications.notification_rule
            WHERE id = $1 AND deleted_at IS NULL
              AND (${lock ? 'tenant_id = $2' : 'tenant_id IS NULL OR tenant_id = $2'})
              AND (property_id IS NULL OR $3::uuid IS NULL OR property_id = $3::uuid)${lock ? ' FOR UPDATE' : ''}`,
          [id, this.tenantId, this.propertyId],
        )
      ).rows[0];
    const row = await read(false);
    if (!row) return null;
    if (!opts.forUpdate || row.tenant_id === null) return toRule(row);
    const locked = await read(true);
    return locked ? toRule(locked) : null;
  }

  async insertOverride(
    row: { readonly id: string; readonly kind: 'dues_reminder' } & NotificationRuleValue,
  ): Promise<StoredNotificationRule | null> {
    if (!this.propertyId) throw new Error('a property rule needs a property in scope');
    const at = this.clock.now();
    const { rows } = await this.client.query<RuleDbRow>(
      `INSERT INTO communications.notification_rule
         (id, tenant_id, property_id, kind, offsets_days, send_time_minutes, channels, enabled, created_at, updated_at,
          created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5::int[], $6, $7::text[], $8, $9, $9, $10, $10)
       ON CONFLICT (tenant_id, property_id, kind) WHERE deleted_at IS NULL DO NOTHING
       RETURNING ${RULE_COLUMNS}`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.kind,
        [...row.offsetsDays],
        row.sendTimeMinutes,
        [...row.channels],
        row.enabled,
        at,
        this.actor,
      ],
    );
    return rows[0] ? toRule(rows[0]) : null;
  }

  async update(
    id: string,
    value: NotificationRuleValue,
    expectedVersion: number,
  ): Promise<StoredNotificationRule | null> {
    const { rows } = await this.client.query<RuleDbRow>(
      `UPDATE communications.notification_rule
          SET offsets_days = $4::int[], send_time_minutes = $5, channels = $6::text[], enabled = $7, updated_at = $8,
              updated_by = $9, version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND version = $3 AND deleted_at IS NULL
       RETURNING ${RULE_COLUMNS}`,
      [
        id,
        this.tenantId,
        expectedVersion,
        [...value.offsetsDays],
        value.sendTimeMinutes,
        [...value.channels],
        value.enabled,
        this.clock.now(),
        this.actor,
      ],
    );
    return rows[0] ? toRule(rows[0]) : null;
  }

  /** R42 / OQ-400: the reset (soft delete) of the tenant's own rule at its version; the default is never the tenant's. */
  async softDelete(id: string, expectedVersion: number): Promise<boolean> {
    const at = this.clock.now();
    const { rowCount } = await this.client.query(
      `UPDATE communications.notification_rule
          SET deleted_at = $4, updated_at = $4, updated_by = $5, version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND version = $3 AND deleted_at IS NULL`,
      [id, this.tenantId, expectedVersion, at, this.actor],
    );
    return (rowCount ?? 0) === 1;
  }
}

export class PgReminderRunRepository implements ReminderRunRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actor: string | null,
    private readonly clock: Clock,
  ) {}

  private property(): string {
    if (!this.propertyId) throw new Error('a reminder run needs a property in scope');
    return this.propertyId;
  }

  async states(localDates: readonly string[]): Promise<ReminderRunState[]> {
    if (localDates.length === 0) return [];
    const { rows } = await this.client.query<{
      id: string;
      local_date: string;
      outcome: ReminderRunRecordOutcome;
      finished: boolean;
      opened_at: Date;
    }>(
      `SELECT id::text, local_date::text, outcome, occurrences IS NOT NULL AS finished, opened_at
         FROM communications.reminder_run
        WHERE tenant_id = $1 AND property_id = $2 AND local_date = ANY($3::date[])
        ORDER BY local_date`,
      [this.tenantId, this.property(), [...localDates]],
    );
    return rows.map((r) => ({
      id: r.id,
      localDate: r.local_date,
      outcome: r.outcome,
      finished: r.finished,
      openedAt: r.opened_at,
    }));
  }

  async latestBefore(localDate: string): Promise<string | null> {
    const { rows } = await this.client.query<{ d: string | null }>(
      `SELECT max(local_date)::text AS d FROM communications.reminder_run
        WHERE tenant_id = $1 AND property_id = $2 AND local_date < $3::date`,
      [this.tenantId, this.property(), localDate],
    );
    return rows[0]?.d ?? null;
  }

  /**
   * The guard of every replica and tick: a new run row, or a recorded skip of the date (rule or module disabled) turned into a run
   * under the row lock of `ON CONFLICT DO UPDATE` (a second caller re-reads the run and updates nothing). The run's id, or null.
   */
  async open(run: ReminderRunRow): Promise<string | null> {
    const { rows } = await this.client.query<{ id: string }>(
      `INSERT INTO communications.reminder_run
         (id, tenant_id, property_id, local_date, rule_id, rule_version, opened_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $8)
       ON CONFLICT (tenant_id, property_id, local_date) DO UPDATE
         SET outcome = 'run', occurrences = NULL, rule_id = EXCLUDED.rule_id, rule_version = EXCLUDED.rule_version,
             opened_at = EXCLUDED.opened_at, updated_at = $9, updated_by = EXCLUDED.updated_by,
             version = communications.reminder_run.version + 1
         WHERE communications.reminder_run.outcome IN ('disabled', 'module_disabled')
       RETURNING id::text`,
      [
        run.id,
        this.tenantId,
        this.property(),
        run.localDate,
        run.ruleId,
        run.ruleVersion,
        run.openedAt,
        this.actor,
        this.clock.now(),
      ],
    );
    return rows[0]?.id ?? null;
  }

  async record(run: ReminderRunRow & { readonly outcome: Exclude<ReminderRunRecordOutcome, 'run'> }): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `INSERT INTO communications.reminder_run
         (id, tenant_id, property_id, local_date, rule_id, rule_version, opened_at, occurrences, outcome, created_by, updated_by)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, 0, $8, $9, $9)
       ON CONFLICT (tenant_id, property_id, local_date) DO NOTHING`,
      [
        run.id,
        this.tenantId,
        this.property(),
        run.localDate,
        run.ruleId,
        run.ruleVersion,
        run.openedAt,
        run.outcome,
        this.actor,
      ],
    );
    return (rowCount ?? 0) === 1;
  }

  /** R43 m6: the run's occurrences counted over every chunk (resumed or not). */
  async finish(id: string): Promise<number> {
    const { rows } = await this.client.query<{ occurrences: number }>(
      `UPDATE communications.reminder_run r
          SET occurrences = (SELECT count(*)::int FROM communications.reminder_occurrence o
                              WHERE o.tenant_id = r.tenant_id AND o.run_id = r.id),
              updated_at = $3, updated_by = $4, version = r.version + 1
        WHERE r.id = $1 AND r.tenant_id = $2
       RETURNING r.occurrences`,
      [id, this.tenantId, this.clock.now(), this.actor],
    );
    return rows[0]?.occurrences ?? 0;
  }
}

export class PgReminderOccurrenceRepository implements ReminderOccurrenceRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string | null,
    private readonly actor: string | null,
  ) {}

  async insert(row: {
    readonly id: string;
    readonly runId: string;
    readonly invoiceId: string;
    readonly offsetDays: number;
    readonly dueDate: string;
    readonly memberId: string;
    readonly sourceKey: string;
  }): Promise<boolean> {
    if (!this.propertyId) throw new Error('a reminder occurrence needs a property in scope');
    const { rowCount } = await this.client.query(
      `INSERT INTO communications.reminder_occurrence
         (id, tenant_id, property_id, run_id, invoice_id, offset_days, due_date, member_id, source_key, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9, $10, $10)
       ON CONFLICT DO NOTHING`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.runId,
        row.invoiceId,
        row.offsetDays,
        row.dueDate,
        row.memberId,
        row.sourceKey,
        this.actor,
      ],
    );
    return (rowCount ?? 0) === 1;
  }
}

/**
 * The reminder unit of work (I7 slice 6): one transaction in the `communications` schema with the RLS context of its scope, the
 * settings adapters (outbox, audit) plus the reminder adapters. A scope without a tenant is refused.
 */
export class PgCommunicationsReminderUnitOfWork implements CommunicationsReminderUnitOfWork {
  constructor(private readonly d: CommunicationsInfraDeps) {}

  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsReminderTx) => Promise<T>): Promise<T> {
    const tenantId = scope.tenantId;
    if (!tenantId) return Promise.reject(new Error('a communications reminder transaction needs a tenant'));
    const actor = scope.userId ?? null;
    const propertyId = scope.propertyId ?? null;
    return withRequestTransaction(this.d.pool, { tenantId, propertyId, userId: actor }, ({ client }) =>
      fn({
        ...communicationsSettingsTx(client, tenantId, propertyId, actor, this.d),
        rules: new PgNotificationRuleRepository(client, tenantId, propertyId, actor, this.d.clock),
        reminderRuns: new PgReminderRunRepository(client, tenantId, propertyId, actor, this.d.clock),
        reminderOccurrences: new PgReminderOccurrenceRepository(client, tenantId, propertyId, actor),
      }),
    );
  }
}
