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
}

export interface ReminderRunRepository {
  /** Whether the property in scope has a run of this local date. */
  exists(localDate: string): Promise<boolean>;
  /** `INSERT ... ON CONFLICT (tenant, property, local date) DO NOTHING`: false for every caller but the first (the guard). */
  open(run: {
    readonly id: string;
    readonly localDate: string;
    readonly ruleId: string;
    readonly ruleVersion: number;
    readonly openedAt: Date;
  }): Promise<boolean>;
  /** Records how many occurrences the run wrote (in the run's transaction). */
  finish(id: string, occurrences: number): Promise<void>;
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

/** Receivables' `DuesReminderQuery.openInvoicesDueOn` row. */
export interface OpenInvoiceForReminder {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly billToMemberId: string | null;
  readonly unitId: string | null;
  readonly dueDate: string;
  readonly balanceMinor: string;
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
}

export interface NotificationRuleDeps {
  readonly uow: CommunicationsReminderUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyMessagingFactsQuery;
  readonly modules: CommunicationsModuleGate;
}
