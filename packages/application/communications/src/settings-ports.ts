import type { AccessDenialLog, AuditRecorder, EventOutbox } from '@propsquare/application-kernel';
import type {
  ChannelKind,
  ConsentRecord,
  PreferenceEntry,
  QuietHoursBypass,
  QuietHoursSetting,
  RecipientKind,
} from '@propsquare/domain-communications';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import type { CommunicationsModuleGate, CommunicationsScope, PropertyMessagingFactsQuery } from './ports';

/**
 * I7 slice 2 (COM-06, COM-08, BR-COM-06, OQ-329, OQ-330, OQ-336): the ports of preferences, WhatsApp consent, property channel
 * settings and metering. One unit of work is one PostgreSQL transaction in the `communications` schema with the RLS context of its
 * scope (ADR-0004); it never writes another context's schema.
 */

/** Whose preferences: a member (a resident of one property) or a user (staff, tenant-wide). Ids only. */
export interface RecipientRef {
  readonly kind: RecipientKind;
  readonly id: string;
}

/** COM-06: the stored matrix of one recipient. `version` is 0 while nothing is stored (the defaults apply). */
export interface StoredPreferenceSet {
  readonly entries: readonly PreferenceEntry[];
  readonly version: number;
  readonly updatedAt: Date | null;
  /** OQ-329: the member version of the last mirrored I2 change, so a late or repeated mirror event changes nothing. */
  readonly mirroredMemberVersion: number | null;
  /**
   * R16 (OQ-361): when the recipient last saved the set through `PUT /me/notification-preferences`; null while only seeds and
   * mirrors wrote it. A set saved directly is authoritative: later I2 mirrors (and seeds) leave it as it is.
   */
  readonly directEditedAt: Date | null;
}

export interface NotificationPreferenceRepository {
  /** The recipient's rows; `forUpdate` locks them for the rest of the transaction. Null when none is stored. */
  get(recipient: RecipientRef, opts?: { readonly forUpdate?: boolean }): Promise<StoredPreferenceSet | null>;
  /**
   * R25 m1: the stored entries of each recipient (keyed `kind:id`; an empty list when none is stored), in one read, no lock.
   * Intake decides a whole audience with it.
   */
  entriesOf(recipients: readonly RecipientRef[]): Promise<ReadonlyMap<string, readonly PreferenceEntry[]>>;
  /** The first write of a recipient: every entry at version 1. False when another transaction stored them first. */
  insert(
    recipient: RecipientRef,
    propertyId: string | null,
    entries: readonly PreferenceEntry[],
    mirroredMemberVersion: number | null,
    directEditedAt: Date | null,
  ): Promise<boolean>;
  /** Every entry takes `version` + 1 (rows missing since a type was added are inserted). False on a stale version. */
  replace(
    recipient: RecipientRef,
    propertyId: string | null,
    entries: readonly PreferenceEntry[],
    expectedVersion: number,
    mirroredMemberVersion: number | null,
    directEditedAt: Date | null,
  ): Promise<boolean>;
}

/** NFR-10 / OQ-330: one append-only consent action. */
export interface ConsentAppend {
  readonly id: string;
  readonly recipient: RecipientRef;
  readonly propertyId: string | null;
  readonly channel: Extract<ChannelKind, 'whatsapp'>;
  readonly action: ConsentRecord['action'];
  readonly at: Date;
  /** Where the consent was given: `me_preferences` (the API), `seed` (synthetic demo data). */
  readonly source: 'me_preferences' | 'seed';
}

export interface ChannelConsentRepository {
  append(record: ConsentAppend): Promise<void>;
  /** The recipient's history on the channel, oldest first. */
  history(recipient: RecipientRef, channel: 'whatsapp'): Promise<ConsentRecord[]>;
  /** Batch (no N+1): the ids of the recipients among these whose latest action on the channel is a grant. */
  consented(recipients: readonly RecipientRef[], channel: 'whatsapp'): Promise<ReadonlySet<string>>;
}

/** COM-08: the channels one property enables (the property in scope). Null while the default applies. */
export interface StoredChannelSetting {
  readonly id: string;
  readonly enabledChannels: readonly ChannelKind[];
  readonly version: number;
  readonly updatedAt: Date;
  /** I7 slice 8 (COM-09): the property's quiet hours (columns of the same row, migration 0143); absent: the default (off). */
  readonly quietHours?: QuietHoursSetting;
}

export interface PropertyChannelSettingRepository {
  /**
   * `forUpdate`: the settings PUT. `forShare` (R56.2): intake and the fan-out with quiet hours on, so a window PUT waits until a
   * hold made against the old window has committed, and then moves it.
   */
  get(opts?: { readonly forUpdate?: boolean; readonly forShare?: boolean }): Promise<StoredChannelSetting | null>;
  /** False when the property already has its row. COM-09: `quietHours` given are stored; otherwise the column defaults. */
  insert(
    id: string,
    enabledChannels: readonly ChannelKind[],
    quietHours?: QuietHoursSetting,
  ): Promise<StoredChannelSetting | null>;
  /** COM-09: `quietHours` given replace the stored ones; otherwise they are kept. */
  update(
    id: string,
    enabledChannels: readonly ChannelKind[],
    expectedVersion: number,
    quietHours?: QuietHoursSetting,
  ): Promise<StoredChannelSetting | null>;
}

/** I7 slice 8 (COM-09, Q-12): Tenancy's published flag read: whether `com.quiet_hours` is on for the tenant. */
export interface QuietHoursFlagQuery {
  isOn(tenantId: string): Promise<boolean>;
}

/** OQ-325: the stored bypass list visible to the tenant (the platform rows of migration 0143, and any of its own). */
export interface QuietHoursBypassReader {
  get(): Promise<QuietHoursBypass>;
}

/**
 * COM-09 (ADR-0018 Addendum G): which held messages a release frees: those of one property (its quiet hours were changed), all
 * of the tenant (the flag is off) or those of the properties whose quiet hours are not enabled.
 */
export type QuietHoldRelease =
  | { readonly kind: 'property'; readonly propertyId: string }
  | { readonly kind: 'all' }
  | { readonly kind: 'not_enabled' };

/** R54: one held message whose `not_before` a move changed (its timed dispatch is scheduled from this). */
export interface MovedHold {
  readonly id: string;
  readonly propertyId: string | null;
  readonly channel: string;
  readonly notBefore: Date;
}

/** COM-09: the quiet-hours holds of queued messages (`message.not_before` with `held_for = 'quiet_hours'`). */
export interface QuietHoldRepository {
  /** Holds a queued message until `until` (lease cleared, no attempt spent). False when it is no longer queued. */
  hold(messageId: string, until: Date): Promise<boolean>;
  /** Frees the queued messages still held past `now` (due at `now`, hold mark cleared); the count freed. `move(now, which, null)`. */
  release(now: Date, which: QuietHoldRelease): Promise<number>;
  /**
   * R54: one UPDATE: the queued messages still held past `now` move to `until` (still held), or with `until` null are freed (due
   * at `now`, hold mark cleared). Only rows whose `not_before` changes are written and returned.
   */
  move(now: Date, which: QuietHoldRelease, until: Date | null): Promise<readonly MovedHold[]>;
}

/** BR-COM-06: the alert marker of a tenant and month (one at most). */
export interface UsageAlertMarker {
  readonly id: string;
  readonly usageMonth: string;
  readonly limit: number;
  readonly totalAtAlert: number;
  readonly alertedAt: Date;
}

export interface UsageRepository {
  increment(usageMonth: string, channel: ChannelKind, by: number): Promise<void>;
  counts(usageMonth: string): Promise<ReadonlyMap<ChannelKind, number>>;
  alert(usageMonth: string): Promise<UsageAlertMarker | null>;
  /**
   * R17 (OQ-362): `INSERT ... ON CONFLICT (tenant_id, usage_month) DO NOTHING`, the only once-a-month guard. False when the
   * month's marker exists already.
   */
  insertAlert(marker: UsageAlertMarker): Promise<boolean>;
}

/** ADR-0006 inbox of the communications consumers. */
export interface CommunicationsInbox {
  seen(consumer: string, eventId: string): Promise<boolean>;
  record(consumer: string, eventId: string, tenantId: string): Promise<void>;
}

export interface CommunicationsSettingsTx {
  readonly preferences: NotificationPreferenceRepository;
  readonly consent: ChannelConsentRepository;
  readonly channelSettings: PropertyChannelSettingRepository;
  readonly usage: UsageRepository;
  readonly inbox: CommunicationsInbox;
  readonly outbox: EventOutbox;
  readonly audit: AuditRecorder;
  /** I7 slice 8 (OQ-325): the stored bypass list. Absent in a composition that binds none: nothing is held. */
  readonly quietHoursBypass?: QuietHoursBypassReader;
  /** I7 slice 8 (COM-09): the holds of queued messages. Absent in a composition that binds none: nothing is held. */
  readonly quietHolds?: QuietHoldRepository;
}

export interface CommunicationsSettingsUnitOfWork {
  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsSettingsTx) => Promise<T>): Promise<T>;
}

// ---------------- Published interfaces of other contexts, declared structurally (ADR-0018 m9) ----------------

/** Tenancy's plan facts: `getEnabledChannels` and the `monthlyNotifications` limit of `getPlanLimits` (null: unlimited). */
export interface PlanFactsQuery {
  enabledChannels(tenantId: string): Promise<readonly string[]>;
  monthlyNotificationLimit(tenantId: string): Promise<number | null>;
}

/** Residency's `memberIdForUser`: the member a user is in a property (not archived), or null. */
export interface MemberOfUserQuery {
  memberIdForUser(input: { tenantId: string; propertyId: string; userId: string }): Promise<string | null>;
  /**
   * R27 (OQ-374): Residency's batched `memberIdsForUsers`: the member of each user in the property (the same choice as
   * memberIdForUser), in one read. Optional on the port so that compositions binding only the single read still compile; every
   * production composition binds it, and the consent check then reads all users at once.
   */
  memberIdsForUsers?(input: {
    tenantId: string;
    propertyId: string;
    userIds: readonly string[];
  }): Promise<ReadonlyMap<string, string>>;
}

/**
 * R15 (OQ-360): Residency's `membersForPreferenceBackfill`: one keyset page of the tenant's members (not archived) with the I2
 * flags and the member version.
 */
export interface MemberPreferenceSourceQuery {
  membersForPreferenceBackfill(input: { tenantId: string; after: string | null; limit: number }): Promise<{
    readonly items: readonly {
      readonly memberId: string;
      readonly propertyId: string;
      readonly notificationPrefs: { readonly email: boolean; readonly sms: boolean; readonly push: boolean };
      readonly version: number;
    }[];
    readonly next: string | null;
  }>;
}

/** NFR-13: the ops metric and alert sink (ids and codes only, never a name or contact). */
export interface CommunicationsMonitor {
  count(metric: string, attrs: Readonly<Record<string, string>>): void;
  alert(name: string, attrs: Readonly<Record<string, string>>): void;
}

export interface CommunicationsSettingsDeps {
  readonly uow: CommunicationsSettingsUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyMessagingFactsQuery;
  readonly modules: CommunicationsModuleGate;
  readonly plans: PlanFactsQuery;
  readonly members: MemberOfUserQuery;
  readonly monitor: CommunicationsMonitor;
  /** I7 slice 8 (COM-09, Q-12): the flag `com.quiet_hours`. Absent: off (the quiet-hours fields are not offered). */
  readonly quietHoursFlag?: QuietHoursFlagQuery;
}
