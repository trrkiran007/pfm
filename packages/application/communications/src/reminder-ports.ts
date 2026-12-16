import type { AccessDenialLog } from '@propsquare/application-kernel';
import type { ChannelKind } from '@propsquare/domain-communications';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import type { CommunicationsModuleGate, CommunicationsScope, PropertyMessagingFactsQuery } from './ports';
import type { CommunicationsMonitor, CommunicationsSettingsTx } from './settings-ports';

/**
 * I7 slice 6 (COM-03, BR-COM-02, BR-COM-03; I7.md "Dues reminders"): the ports of the dues reminders. One unit of work is one
 * PostgreSQL transaction in the `communications` schema with the RLS context of its scope (ADR-0004); it never writes another
 * context's schema. Receivables and Tenancy are read through their published queries, declared here structurally (ADR-0018 m9).
 */

/** A stored notification rule (migration 0135): the platform default (tenant and property null) or a property's own. */
export interface StoredNotificationRule {
  readonly id: string;
  readonly tenantId: string | null;
  readonly propertyId: string | null;
  readonly kind: 'dues_reminder';
  readonly offsetsDays: readonly number[];
  readonly sendTimeMinutes: number;
  readonly channels: readonly ChannelKind[];
  readonly enabled: boolean;
  readonly version: number;
  readonly updatedAt: Date;
}

export type NotificationRuleValue = Pick<
  StoredNotificationRule,
  'offsetsDays' | 'sendTimeMinutes' | 'channels' | 'enabled'
>;

export interface NotificationRuleRepository {
  /** The rules of the kind this transaction may see: the platform default and the own rule of the property in scope. */
  listVisible(kind: 'dues_reminder'): Promise<StoredNotificationRule[]>;
  /** One visible rule (`forUpdate` locks it); null when it is not visible (another tenant's or property's, or unknown). */
  get(id: string, opts?: { readonly forUpdate?: boolean }): Promise<StoredNotificationRule | null>;
  /** The property's own rule at version 1; null when the property has one already (the unique key). */
  insertOverride(
    row: { readonly id: string; readonly kind: 'dues_reminder' } & NotificationRuleValue,
  ): Promise<StoredNotificationRule | null>;
  /** The own rule at `expectedVersion` + 1; null on a stale version (or a rule this tenant may not write). */
  update(id: string, value: NotificationRuleValue, expectedVersion: number): Promise<StoredNotificationRule | null>;
  /**
   * R42 / OQ-400: the reset of the property's own rule (soft delete: `deleted_at`, version + 1); false on a stale version or a
   * rule this tenant may not write. The platform default is never deleted.
   */
  softDelete(id: string, expectedVersion: number): Promise<boolean>;
}

/**
 * R40 / R43 (migration 0137): what a run row of a local date records: a run (finished once its occurrences are counted), a date
 * missed (older than yesterday, never sent, alerted once), or a date skipped because the rule or the module was disabled.
 */
export type ReminderRunRecordOutcome = 'run' | 'missed' | 'disabled' | 'module_disabled';

export interface ReminderRunState {
  readonly id: string;
  readonly localDate: string;
  readonly outcome: ReminderRunRecordOutcome;
  /** A run whose occurrences were counted (`occurrences` set); a recorded skip or missed date is finished too. */
  readonly finished: boolean;
  /** When the row was opened (or turned into a run): an unfinished run younger than the resume delay is still being written. */
  readonly openedAt: Date;
}

export interface ReminderRunRow {
  readonly id: string;
  readonly localDate: string;
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly openedAt: Date;
}

export interface ReminderRunRepository {
  /** The run rows of the property in scope on these local dates. */
  states(localDates: readonly string[]): Promise<ReminderRunState[]>;
  /** The latest local date before `localDate` that has a row (any outcome); null when the property never had one. */
  latestBefore(localDate: string): Promise<string | null>;
  /**
   * The guard: the run row of the date (`ON CONFLICT (tenant, property, local date)`), or a recorded skip of that date turned into
   * a run (the rule or module enabled again). The run's id; null for every caller but the first (another run holds the date).
   */
  open(run: ReminderRunRow): Promise<string | null>;
  /** A missed or skipped date, finished with no occurrence (`ON CONFLICT DO NOTHING`); false when the date has a row already. */
  record(run: ReminderRunRow & { readonly outcome: Exclude<ReminderRunRecordOutcome, 'run'> }): Promise<boolean>;
  /** R43 m6: finishes the run with the count of its occurrences (every chunk, resumed or not); the count. */
  finish(id: string): Promise<number>;
}

export interface ReminderOccurrenceRepository {
  /**
   * `INSERT ... ON CONFLICT (tenant, invoice, offset) DO NOTHING`: false when the reminder of this invoice and offset exists.
   * `sourceKey` is the BR-COM-02 source key of its notice: the message link (`message.source_event_id`).
   */
  insert(row: {
    readonly id: string;
    readonly runId: string;
    readonly invoiceId: string;
    readonly offsetDays: number;
    readonly dueDate: string;
    readonly memberId: string;
    readonly sourceKey: string;
  }): Promise<boolean>;
}

export interface CommunicationsReminderTx extends CommunicationsSettingsTx {
  readonly rules: NotificationRuleRepository;
  readonly reminderRuns: ReminderRunRepository;
  readonly reminderOccurrences: ReminderOccurrenceRepository;
}

export interface CommunicationsReminderUnitOfWork {
  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsReminderTx) => Promise<T>): Promise<T>;
}

/**
 * `communications.dues-reminder.due.v1` (I7 slice 6): written with each occurrence; Communications' intake turns it into the notice.
 * Ids, the due date, the offset and a channel code only (ADR-0008).
 */
export interface DuesReminderDuePayload extends Record<string, unknown> {
  /** The BR-COM-02 source key: the occurrence key, with `:<channel>` when the rule names some channels only. */
  readonly requestKey: string;
  readonly invoiceId: string;
  readonly dueDate: string;
  readonly offsetDays: number;
  readonly memberId: string;
  readonly unitId: string | null;
  /** Null: every channel of the catalogue entry. */
  readonly channel: ChannelKind | null;
}

// ---------------- Published interfaces of other contexts, declared structurally (ADR-0018 m9) ----------------

/** Receivables' `DuesReminderQuery.openInvoicesDueOn` row (R44 m4: ids and the due date only). */
export interface OpenInvoiceForReminder {
  readonly invoiceId: string;
  readonly billToMemberId: string | null;
  readonly unitId: string | null;
  readonly dueDate: string;
}

export interface DuesReminderInvoiceQuery {
  openInvoicesDueOn(
    tenantId: string,
    propertyId: string,
    dueDates: readonly string[],
  ): Promise<readonly OpenInvoiceForReminder[]>;
}

/** Receivables' `InvoiceReminderStatus.forInvoices` (BR-COM-03): the settlement state of invoices now. */
export interface InvoiceReminderStatusQuery {
  forInvoices(
    tenantId: string,
    propertyId: string,
    invoiceIds: readonly string[],
  ): Promise<readonly { readonly invoiceId: string; readonly state: string }[]>;
}

/** What the scheduler needs of a property (Tenancy's `getProperties`): its status and IANA timezone. */
export interface ReminderPropertyFacts {
  readonly id: string;
  readonly status: string;
  readonly timezone: string;
}

/** Tenancy's `getProperties(tenantId, null)` under that tenant: the tenant's properties (never another tenant's). */
export interface TenantPropertiesQuery {
  properties(tenantId: string): Promise<readonly ReminderPropertyFacts[]>;
}

export interface DuesReminderSchedulerDeps {
  readonly uow: CommunicationsReminderUnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: TenantPropertiesQuery;
  readonly dues: DuesReminderInvoiceQuery;
  readonly monitor: CommunicationsMonitor;
  /** R43 / OQ-403: Tenancy's module gate; a property whose communications module is disabled is skipped. */
  readonly modules: CommunicationsModuleGate;
  /** R43 m6: occurrences written per transaction (default REMINDER_RUN_CHUNK_SIZE). */
  readonly chunkSize?: number;
}

export interface NotificationRuleDeps {
  readonly uow: CommunicationsReminderUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyMessagingFactsQuery;
  readonly modules: CommunicationsModuleGate;
}
