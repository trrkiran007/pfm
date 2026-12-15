import {
  abort,
  abortable,
  activeTenant,
  AppErrorCodes,
  appError,
  auditBy,
  guard,
  notFoundLogged,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  DEFAULT_PROPERTY_CHANNELS,
  DEFAULT_QUIET_HOURS,
  applyPreferenceChanges,
  categoryOf,
  currentConsent,
  defaultPreferenceMatrix,
  effectivePreference,
  isCountedChannel,
  isFinancialType,
  isQuotaExhausted,
  mirrorLegacyPrefs,
  reachedLimit,
  usageMonth,
  usagePercent,
  USAGE_TIME_ZONE,
  validatePropertyChannels,
  validateQuietHours,
  quietWindowEnd,
  type ChannelKind,
  type ConsentAction,
  type ConsentRecord,
  type LegacyNotificationPrefs,
  type NotificationCategory,
  type NotificationType,
  type PreferenceChange,
  type PreferenceEntry,
  type QuietHoursSetting,
  type RecipientKind,
} from '@propsquare/domain-communications';
import {
  domainError,
  err,
  isValidTimeZone,
  ok,
  type Actor,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import { CommunicationsEvents, PREFERENCE_BACKFILL_CONSUMER } from './events';
import type { PropertyMessagingFacts, R, WhatsAppConsentQuery } from './ports';
import { quietHoursOn, sameQuietHours, scheduleMoved } from './quiet-hours';
import type {
  CommunicationsSettingsDeps,
  CommunicationsSettingsTx,
  MemberPreferenceSourceQuery,
  RecipientRef,
  StoredChannelSetting,
  StoredPreferenceSet,
} from './settings-ports';

const versionConflict = (what: string): DomainError =>
  appError(AppErrorCodes.VERSION_CONFLICT, `The ${what} changed meanwhile; reload and retry`);
const forbidden = (permission: string): DomainError =>
  domainError('FORBIDDEN', 'You do not have permission for this action', [{ permission }]);

const SYSTEM_META: RequestMeta = { requestId: 'communications.worker', ip: null, userAgent: null };

// ---------------------------------------------------------------- COM-06 preferences ----------------------------------------

export interface PreferenceEntryView {
  readonly type: NotificationType;
  readonly category: NotificationCategory;
  readonly channel: ChannelKind;
  readonly enabled: boolean;
  /** COM-06 / OQ-324: in-app of a financial type cannot be turned off. */
  readonly locked: boolean;
}

export interface PreferencesView {
  /** Whose preferences these are: the caller's member in the active property, or the caller as a user (staff). */
  readonly recipient: { readonly kind: RecipientKind; readonly propertyId: string | null };
  readonly entries: readonly PreferenceEntryView[];
  /** OQ-330 / NFR-10: the current WhatsApp consent and when it was given. */
  readonly whatsappConsent: { readonly granted: boolean; readonly at: string | null };
  /** 0 while nothing is stored (the defaults apply). */
  readonly version: number;
  readonly updatedAt: string | null;
}

export interface PreferencesUpdate {
  readonly version: number;
  readonly changes: readonly PreferenceChange[];
  readonly whatsappConsent: ConsentAction | null;
}

/** The full matrix of a recipient: stored entries over the defaults (a type added later takes its defaults). */
function completeMatrix(kind: RecipientKind, stored: readonly PreferenceEntry[] | undefined): PreferenceEntry[] {
  const byKey = new Map((stored ?? []).map((e) => [`${e.type}|${e.channel}`, e.enabled]));
  return defaultPreferenceMatrix(kind).map((e) => {
    const v = byKey.get(`${e.type}|${e.channel}`);
    return v === undefined ? e : { ...e, enabled: v };
  });
}

function preferencesView(
  kind: RecipientKind,
  propertyId: string | null,
  set: StoredPreferenceSet | null,
  history: readonly ConsentRecord[],
): PreferencesView {
  const matrix = completeMatrix(kind, set?.entries);
  const granted = currentConsent(history);
  const lastGrant = [...history].reverse().find((h) => h.action === 'granted');
  return {
    recipient: { kind, propertyId },
    entries: matrix.map((e) => ({
      type: e.type,
      category: categoryOf(e.type),
      channel: e.channel,
      enabled: effectivePreference(matrix, e.type, e.channel),
      locked: e.channel === 'in_app' && isFinancialType(e.type),
    })),
    whatsappConsent: { granted, at: granted && lastGrant ? lastGrant.at.toISOString() : null },
    version: set?.version ?? 0,
    updatedAt: set?.updatedAt ? set.updatedAt.toISOString() : null,
  };
}

interface ResolvedRecipient {
  readonly tenantId: string;
  readonly ref: RecipientRef;
  readonly propertyId: string | null;
}

/**
 * COM-06 (I7.md "Endpoints": `GET/PUT /me/notification-preferences`, own): consumers and staff read and change their own
 * preferences per channel and type. The recipient is the caller's member in the active property when there is one (a resident),
 * otherwise the caller as a user (staff, tenant-wide). Nothing here is addressed by id, so nobody reaches another person's rows.
 */
export class PreferenceService {
  private readonly consentSource: 'me_preferences' | 'seed';

  /**
   * R14 m6: `consentSource` records where a consent came from. The API composition builds the default (`me_preferences`); only
   * the demo seed composition builds an instance with `seed`. It is not a parameter of the use case.
   */
  constructor(
    private readonly d: CommunicationsSettingsDeps,
    opts: { readonly consentSource?: 'me_preferences' | 'seed' } = {},
  ) {
    this.consentSource = opts.consentSource ?? 'me_preferences';
  }

  private async recipientOf(actor: Actor): R<ResolvedRecipient> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const propertyId = actor.activePropertyId;
    const memberId = propertyId
      ? await this.d.members.memberIdForUser({ tenantId: tid.value, propertyId, userId: actor.userId })
      : null;
    if (memberId && propertyId) return ok({ tenantId: tid.value, ref: { kind: 'member', id: memberId }, propertyId });
    // R14 m3: a consumer (no staff role in the tenant) has preferences only as a member of the active property.
    const staff = actor.grants.some((g) => g.tenantId === tid.value && g.role !== 'CONSUMER');
    if (!staff)
      return err(
        appError(
          AppErrorCodes.ACTIVE_PROPERTY_REQUIRED,
          'Select a property where you are a member to read or change your notification preferences',
        ),
      );
    return ok({ tenantId: tid.value, ref: { kind: 'user', id: actor.userId }, propertyId: null });
  }

  async get(actor: Actor, _meta: RequestMeta): R<PreferencesView> {
    const r = await this.recipientOf(actor);
    if (!r.ok) return r;
    const { tenantId, ref, propertyId } = r.value;
    return this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const set = await tx.preferences.get(ref);
      const history = await tx.consent.history(ref, 'whatsapp');
      return ok(preferencesView(ref.kind, propertyId, set, history));
    });
  }

  /** R16 (OQ-361): a direct save marks the set authoritative (`directEditedAt`), so later I2 mirrors leave it as it is. */
  async put(actor: Actor, input: PreferencesUpdate, meta: RequestMeta): R<PreferencesView> {
    const source = this.consentSource;
    const r = await this.recipientOf(actor);
    if (!r.ok) return r;
    const { tenantId, ref, propertyId } = r.value;
    const now = this.d.clock.now();
    return abortable(() =>
      this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const set = await tx.preferences.get(ref, { forUpdate: true });
        if ((set?.version ?? 0) !== input.version) return err(versionConflict('preferences'));
        const before = completeMatrix(ref.kind, set?.entries);
        const next = applyPreferenceChanges(ref.kind, before, input.changes, input.whatsappConsent);
        if (!next.ok) return next;
        const written = set
          ? await tx.preferences.replace(ref, propertyId, next.value, set.version, set.mirroredMemberVersion, now)
          : await tx.preferences.insert(ref, propertyId, next.value, null, now);
        if (!written) return err(versionConflict('preferences'));
        const consent: ConsentRecord['action'] | null =
          input.whatsappConsent === 'grant' ? 'granted' : input.whatsappConsent === 'revoke' ? 'revoked' : null;
        if (consent)
          await tx.consent.append({
            id: this.d.ids.next(),
            recipient: ref,
            propertyId,
            channel: 'whatsapp',
            action: consent,
            at: now,
            source,
          });
        const changedAt = next.value.flatMap((e, i) => (before[i]?.enabled === e.enabled ? [] : [i]));
        await tx.audit.record({
          action: 'communications.preferences.updated',
          entityType: 'notification_preference',
          entityId: ref.id,
          tenantId,
          propertyId,
          ...auditBy(actor, meta),
          before: { changed: changedAt.map((i) => before[i]) },
          after: { changed: changedAt.map((i) => next.value[i]), whatsappConsent: consent },
        });
        const stored = await tx.preferences.get(ref);
        if (!stored) return abort(versionConflict('preferences'));
        return ok(preferencesView(ref.kind, propertyId, stored, await tx.consent.history(ref, 'whatsapp')));
      }),
    );
  }
}

/**
 * OQ-330 / OQ-355 (owner ruling R13 exit): the WhatsApp consent port bound to the recorded consent (it replaces the named
 * NoRecordedConsent adapter of slice 1 in the API and the worker). A user has consent when the latest action recorded for them
 * as a user recipient is a grant, or (R14 m4) with a property, when the latest action of their member there is a grant.
 */
export class RecordedWhatsAppConsent implements WhatsAppConsentQuery {
  constructor(private readonly d: Pick<CommunicationsSettingsDeps, 'uow' | 'members'>) {}

  async hasConsent(tenantId: string, userId: string, propertyId: string | null = null): Promise<boolean> {
    const memberId = propertyId ? await this.d.members.memberIdForUser({ tenantId, propertyId, userId }) : null;
    const recipients: RecipientRef[] = [{ kind: 'user', id: userId }];
    if (memberId) recipients.push({ kind: 'member', id: memberId });
    return this.d.uow.run(
      { tenantId, propertyId: null, userId },
      async (tx) => (await tx.consent.consented(recipients, 'whatsapp')).size > 0,
    );
  }

  /**
   * R25 m1: the users (of those given) with a recorded consent, their member consent in the property included, in one consent
   * read. R27 (OQ-374): the members of all users are read in one batched residency read (memberIdsForUsers); a composition that
   * binds only the single read falls back to it per user.
   */
  async consentedUsers(tenantId: string, userIds: readonly string[], propertyId: string | null): Promise<Set<string>> {
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return new Set();
    const memberOf = new Map<string, string>();
    if (propertyId) {
      const batched = this.d.members.memberIdsForUsers;
      if (batched) {
        const found = await batched.call(this.d.members, { tenantId, propertyId, userIds: unique });
        for (const userId of unique) {
          const memberId = found.get(userId);
          if (memberId) memberOf.set(memberId, userId);
        }
      } else
        for (const userId of unique) {
          const memberId = await this.d.members.memberIdForUser({ tenantId, propertyId, userId });
          if (memberId) memberOf.set(memberId, userId);
        }
    }
    const recipients: RecipientRef[] = [
      ...unique.map((id) => ({ kind: 'user' as const, id })),
      ...[...memberOf.keys()].map((id) => ({ kind: 'member' as const, id })),
    ];
    const consented = await this.d.uow.run({ tenantId, propertyId: null, userId: null }, (tx) =>
      tx.consent.consented(recipients, 'whatsapp'),
    );
    const out = new Set<string>();
    for (const id of consented) {
      if (unique.includes(id)) out.add(id);
      const viaMember = memberOf.get(id);
      if (viaMember) out.add(viaMember);
    }
    return out;
  }
}

// ---------------------------------------------------------------- COM-08 property channel settings ----------------------------

export interface ChannelSettingsView {
  readonly propertyId: string;
  readonly enabledChannels: readonly ChannelKind[];
  /** The channels the tenant's plan allows (a property enables a subset). */
  readonly planChannels: readonly string[];
  /** 0 while the default applies. */
  readonly version: number;
  readonly updatedAt: string | null;
  /**
   * I7 slice 8 (COM-09): the property's quiet hours, present only while the flag `com.quiet_hours` is on for the tenant (the
   * default 22:00 to 07:00, off, until set). With the flag off the field is omitted, so the answer is exactly as before.
   */
  readonly quietHours?: QuietHoursSetting;
}

export interface ChannelSettingsUpdate {
  readonly version: number;
  readonly enabledChannels: readonly string[];
  /** I7 slice 8 (COM-09): replaces the quiet hours (flag on only; 404 FEATURE_DISABLED otherwise). Omitted: kept. */
  readonly quietHours?: { readonly enabled: unknown; readonly start: unknown; readonly end: unknown };
}

// The property's own configuration: the tenant admin and the property manager hold property update (see the slice report).
const SETTINGS_PERMISSION: Permission = 'property:update';
const SETTINGS_ENTITY = 'property_channel_setting';

function settingsView(
  propertyId: string,
  row: StoredChannelSetting | null,
  plan: readonly string[],
  quietOn = false,
): ChannelSettingsView {
  return {
    propertyId,
    enabledChannels: [...(row?.enabledChannels ?? DEFAULT_PROPERTY_CHANNELS)],
    planChannels: [...plan],
    version: row?.version ?? 0,
    updatedAt: row ? row.updatedAt.toISOString() : null,
    ...(quietOn ? { quietHours: { ...(row?.quietHours ?? DEFAULT_QUIET_HOURS) } } : {}),
  };
}

const featureDisabled = (): DomainError =>
  appError(AppErrorCodes.FEATURE_DISABLED, 'Quiet hours are not enabled for this tenant', [{ field: 'quietHours' }]);
const timezoneInvalid = (): DomainError =>
  appError(
    AppErrorCodes.PROPERTY_TIMEZONE_INVALID,
    "The property's timezone is not valid; correct it in the property",
    [{ field: 'timezone' }],
  );

/**
 * COM-08 (I7.md "Endpoints": `GET/PUT .../communication-settings`): the channels a property enables, within its plan. Tenant
 * admin and property manager. The quiet-hours fields arrive with slice 8 (COM-09, flag `com.quiet_hours`).
 */
export class ChannelSettingsService {
  constructor(private readonly d: CommunicationsSettingsDeps) {}

  private async enter(
    actor: Actor,
    propertyId: string,
    meta: RequestMeta,
    write: boolean,
  ): R<{ tenantId: string; facts: PropertyMessagingFacts }> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const target = { tenantId: tid.value, propertyId, entityType: SETTINGS_ENTITY, entityId: propertyId };
    const g = await guard(this.d.denials, actor, SETTINGS_PERMISSION, target, meta);
    if (!g.ok) return g;
    if (!g.value.unrestricted) return err(forbidden(SETTINGS_PERMISSION));
    const [facts] = await this.d.properties.facts(tid.value, [propertyId]);
    if (!facts || facts.id !== propertyId)
      return notFoundLogged(this.d.denials, actor, SETTINGS_PERMISSION, target, meta);
    if (!(await this.d.modules.isEnabled(tid.value, propertyId)))
      return err(
        appError(AppErrorCodes.MODULE_DISABLED, 'The communications module is not enabled for this property', [
          { module: 'communications' },
        ]),
      );
    if (write && facts.status === 'archived')
      return err(appError(AppErrorCodes.PROPERTY_ARCHIVED, 'The property is archived'));
    return ok({ tenantId: tid.value, facts });
  }

  async get(actor: Actor, propertyId: string, meta: RequestMeta): R<ChannelSettingsView> {
    const e = await this.enter(actor, propertyId, meta, false);
    if (!e.ok) return e;
    const plan = await this.d.plans.enabledChannels(e.value.tenantId);
    const quietOn = await quietHoursOn(this.d.quietHoursFlag, e.value.tenantId);
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) =>
      ok(settingsView(propertyId, await tx.channelSettings.get(), plan, quietOn)),
    );
  }

  /**
   * COM-08, COM-09 (I7 slice 8): the channels, and with the flag on the quiet hours (version-checked together: one row, one
   * version). With the flag off a body that sets quiet hours is 404 FEATURE_DISABLED. Enabling them on a property whose timezone
   * is not valid is 422 PROPERTY_TIMEZONE_INVALID. A change of the quiet hours moves the property's held messages in the same
   * transaction to the new window's end, or frees them when it does not cover now (OQ-452 as changed by R54). Audited before and
   * after.
   */
  async put(actor: Actor, propertyId: string, input: ChannelSettingsUpdate, meta: RequestMeta): R<ChannelSettingsView> {
    const e = await this.enter(actor, propertyId, meta, true);
    if (!e.ok) return e;
    const tenantId = e.value.tenantId;
    const quietOn = await quietHoursOn(this.d.quietHoursFlag, tenantId);
    let quiet: QuietHoursSetting | undefined;
    if (input.quietHours !== undefined) {
      if (!quietOn) return err(featureDisabled());
      const checked = validateQuietHours(input.quietHours);
      if (!checked.ok) return checked;
      if (checked.value.enabled && !isValidTimeZone(e.value.facts.timezone)) return err(timezoneInvalid());
      quiet = checked.value;
    }
    const plan = await this.d.plans.enabledChannels(tenantId);
    const channels = validatePropertyChannels(input.enabledChannels, plan);
    if (!channels.ok) return channels;
    return abortable(() =>
      this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const row = await tx.channelSettings.get({ forUpdate: true });
        if ((row?.version ?? 0) !== input.version) return err(versionConflict('communication settings'));
        const saved = row
          ? await tx.channelSettings.update(row.id, channels.value, row.version, ...(quiet ? [quiet] : []))
          : await tx.channelSettings.insert(this.d.ids.next(), channels.value, ...(quiet ? [quiet] : []));
        if (!saved) return err(versionConflict('communication settings'));
        const beforeQuiet = row?.quietHours ?? DEFAULT_QUIET_HOURS;
        const afterQuiet = saved.quietHours ?? quiet ?? beforeQuiet;
        await tx.audit.record({
          action: 'communications.channel-settings.updated',
          entityType: SETTINGS_ENTITY,
          entityId: saved.id,
          tenantId,
          propertyId,
          ...auditBy(actor, meta),
          before: {
            enabledChannels: [...(row?.enabledChannels ?? DEFAULT_PROPERTY_CHANNELS)],
            ...(quietOn ? { quietHours: { ...beforeQuiet } } : {}),
          },
          after: {
            enabledChannels: [...saved.enabledChannels],
            ...(quietOn ? { quietHours: { ...afterQuiet } } : {}),
          },
        });
        // OQ-452 as changed by R54: a changed window moves the property's held messages, in this transaction, to the end of the
        // new window computed once (or frees them when it does not cover now), and schedules each moved message's dispatch.
        if (quiet && !sameQuietHours(beforeQuiet, quiet) && tx.quietHolds) {
          const now = this.d.clock.now();
          const until = quiet.enabled
            ? quietWindowEnd(now, { start: quiet.start, end: quiet.end, timeZone: e.value.facts.timezone })
            : null;
          const moved = await tx.quietHolds.move(now, { kind: 'property', propertyId }, until);
          await scheduleMoved(tx.outbox, tenantId, moved);
        }
        return ok(settingsView(propertyId, { ...saved, quietHours: afterQuiet }, plan, quietOn));
      }),
    );
  }
}

// ---------------------------------------------------------------- BR-COM-06 metering ----------------------------------------

export interface AcceptedSend {
  readonly tenantId: string;
  readonly channel: ChannelKind;
  /** When the provider accepted the message. */
  readonly at: Date;
}

export interface MeteringOutcome {
  readonly counted: boolean;
  /** The tenant's counted total of the month after this send (0 when nothing was counted). */
  readonly total: number;
  /** True for the one send whose transaction stored the month's alert marker (at or above 100%, once a month). */
  readonly alerted: boolean;
}

/**
 * BR-COM-06 / OQ-336 application port: slice 3's dispatcher calls it when a provider accepts an external message. It never blocks
 * a message: it counts, and the send that crosses 100% raises the month's one alert.
 */
export interface UsageMeter {
  recordAccepted(send: AcceptedSend): Promise<MeteringOutcome>;
}

export interface UsageView {
  readonly usageMonth: string;
  readonly timeZone: string;
  readonly limit: number | null;
  readonly total: number;
  readonly percent: number | null;
  readonly quotaExhausted: boolean;
  readonly byChannel: readonly { readonly channel: ChannelKind; readonly count: number }[];
  readonly alertedAt: string | null;
}

// R14 m7: a read is guarded by tenant.settings read plus the tenant admin role (BR-COM-06: "the tenant admin is alerted"; the
// property manager and accountant hold tenant.settings read but not the usage).
const USAGE_PERMISSION: Permission = 'tenant.settings:read';
const USAGE_ROLE = 'TENANT_ADMIN';
const COUNTED_ORDER: readonly ChannelKind[] = ['email', 'whatsapp', 'sms', 'push'];

/**
 * In the caller's transaction (ADR-0018 addendum, R17: slice 3 meters as the last statement of its "sent" transaction, so each
 * message is counted exactly once through its state transition): count one accepted external send and, when the month's total
 * is at or above the limit, try to store the month's alert marker. The marker's unique key (INSERT ... ON CONFLICT DO NOTHING)
 * is the only once-guard (OQ-362): no lock, and `communications.usage.plan-limit-reached.v1` is written only by the transaction
 * whose insert happened. Never blocks a message.
 */
export async function meterAcceptedSend(
  tx: CommunicationsSettingsTx,
  send: AcceptedSend,
  limit: number | null,
  alertId: string,
): Promise<MeteringOutcome> {
  if (!isCountedChannel(send.channel)) return { counted: false, total: 0, alerted: false };
  const month = usageMonth(send.at);
  await tx.usage.increment(month, send.channel, 1);
  const total = [...(await tx.usage.counts(month)).values()].reduce((a, b) => a + b, 0);
  if (limit === null || !reachedLimit(total, limit)) return { counted: true, total, alerted: false };
  const inserted = await tx.usage.insertAlert({
    id: alertId,
    usageMonth: month,
    limit,
    totalAtAlert: total,
    alertedAt: send.at,
  });
  if (!inserted) return { counted: true, total, alerted: false };
  await tx.outbox.append({
    type: CommunicationsEvents.PlanLimitReached,
    tenantId: send.tenantId,
    propertyId: null,
    aggregateId: alertId,
    payload: { usageMonth: month, limitCount: limit, totalCount: total },
  });
  return { counted: true, total, alerted: true };
}

/**
 * BR-COM-06 / OQ-336 (I7.md "Metering"): counting, the once-a-month alert, the published `isAnnouncementQuotaExhausted` query
 * (slice 7 refuses announcements at 100%; transactional messages are never blocked) and `GET /tenant/notification-usage`.
 */
export class UsageService implements UsageMeter {
  constructor(private readonly d: CommunicationsSettingsDeps) {}

  async recordAccepted(send: AcceptedSend): Promise<MeteringOutcome> {
    if (!isCountedChannel(send.channel)) return { counted: false, total: 0, alerted: false };
    const limit = await this.d.plans.monthlyNotificationLimit(send.tenantId);
    const alertId = this.d.ids.next();
    const outcome = await this.d.uow.run({ tenantId: send.tenantId, propertyId: null, userId: null }, (tx) =>
      meterAcceptedSend(tx, send, limit, alertId),
    );
    this.d.monitor.count('notification_usage_counted', { tenantId: send.tenantId, channel: send.channel });
    // NFR-13: the ops alert, raised only by the one send whose transaction committed the marker.
    if (outcome.alerted)
      this.d.monitor.alert('notification_plan_limit_reached', {
        tenantId: send.tenantId,
        usageMonth: usageMonth(send.at),
      });
    return outcome;
  }

  /** Published query (slice 7, OQ-336): whether the tenant's month is at or above 100% of its plan's volume. */
  async isAnnouncementQuotaExhausted(tenantId: string, at: Date): Promise<boolean> {
    const limit = await this.d.plans.monthlyNotificationLimit(tenantId);
    if (limit === null) return false;
    const month = usageMonth(at);
    const total = await this.d.uow.run({ tenantId, propertyId: null, userId: null }, async (tx) =>
      [...(await tx.usage.counts(month)).values()].reduce((a, b) => a + b, 0),
    );
    return isQuotaExhausted(total, limit);
  }

  async get(actor: Actor, query: { readonly usageMonth?: string | undefined }, meta: RequestMeta): R<UsageView> {
    const tid = activeTenant(actor);
    if (!tid.ok) return tid;
    const g = await guard(
      this.d.denials,
      actor,
      USAGE_PERMISSION,
      { tenantId: tid.value, entityType: 'usage_counter', entityId: null },
      meta,
    );
    if (!g.ok) return g;
    if (!actor.grants.some((x) => x.tenantId === tid.value && x.role === USAGE_ROLE))
      return err(
        domainError('FORBIDDEN', 'You do not have permission for this action', [
          { permission: USAGE_PERMISSION, role: USAGE_ROLE },
        ]),
      );
    const month = query.usageMonth ?? usageMonth(this.d.clock.now());
    const limit = await this.d.plans.monthlyNotificationLimit(tid.value);
    return this.d.uow.run({ tenantId: tid.value, propertyId: null, userId: actor.userId }, async (tx) => {
      const counts = await tx.usage.counts(month);
      const alert = await tx.usage.alert(month);
      const byChannel = COUNTED_ORDER.flatMap((channel) => {
        const count = counts.get(channel) ?? 0;
        return count > 0 ? [{ channel, count }] : [];
      });
      const total = byChannel.reduce((a, b) => a + b.count, 0);
      return ok({
        usageMonth: month,
        timeZone: USAGE_TIME_ZONE,
        limit,
        total,
        percent: usagePercent(total, limit),
        quotaExhausted: isQuotaExhausted(total, limit),
        byChannel,
        alertedAt: alert ? alert.alertedAt.toISOString() : null,
      });
    });
  }
}

// ---------------------------------------------------------------- OQ-329 seeding and mirror ----------------------------------

export interface MemberCreatedInput {
  readonly consumer: string;
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly memberId: string;
  /** The I2 flags carried by the event (OQ-329); null when absent (an event written before slice 2). */
  readonly legacy: LegacyNotificationPrefs | null;
  /** R15 (OQ-360): the member version the flags were read at (the backfill); an older mirror then changes nothing. */
  readonly memberVersion?: number | null;
}

export interface LegacyPrefsChangedInput {
  readonly consumer: string;
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly memberId: string;
  readonly memberVersion: number;
  readonly before: LegacyNotificationPrefs;
  readonly after: LegacyNotificationPrefs;
}

const systemAudit = { actorUserId: null, actorKind: 'system' as const, meta: SYSTEM_META };

/**
 * OQ-329 (owner ruling 2026-12-10, expand step): Communications owns the preferences. `residency.member.created.v1` seeds the
 * member's matrix (email from the I2 flag); `residency.member.notification-prefs-changed.v1` mirrors a changed I2 email flag for
 * one release. Each event is processed once (inbox row and effect in one transaction, ADR-0006); a mirror of an older member
 * version than the last one applied changes nothing, so delivery order does not matter.
 */
export class PreferenceSeeder {
  constructor(private readonly d: Pick<CommunicationsSettingsDeps, 'uow'>) {}

  async memberCreated(
    input: MemberCreatedInput,
  ): Promise<Result<{ duplicate: boolean; seeded: boolean }, DomainError>> {
    const ref: RecipientRef = { kind: 'member', id: input.memberId };
    return this.d.uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(input.consumer, input.eventId))
        return ok<{ duplicate: boolean; seeded: boolean }>({ duplicate: true, seeded: false });
      const existing = await tx.preferences.get(ref, { forUpdate: true });
      const seeded =
        !existing &&
        (await tx.preferences.insert(
          ref,
          input.propertyId,
          defaultPreferenceMatrix('member', input.legacy ?? undefined),
          input.memberVersion ?? null,
          null,
        ));
      if (seeded)
        await tx.audit.record({
          action: 'communications.preferences.seeded',
          entityType: 'notification_preference',
          entityId: input.memberId,
          tenantId: input.tenantId,
          propertyId: input.propertyId,
          ...systemAudit,
          after: { source: 'residency.member.created.v1', email: input.legacy?.email ?? true },
        });
      await tx.inbox.record(input.consumer, input.eventId, input.tenantId);
      return ok({ duplicate: false, seeded });
    });
  }

  async legacyPrefsChanged(
    input: LegacyPrefsChangedInput,
  ): Promise<Result<{ duplicate: boolean; applied: boolean }, DomainError>> {
    const ref: RecipientRef = { kind: 'member', id: input.memberId };
    return abortable<{ duplicate: boolean; applied: boolean }>(() =>
      this.d.uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
        if (await tx.inbox.seen(input.consumer, input.eventId)) return ok({ duplicate: true, applied: false });
        const set = await tx.preferences.get(ref, { forUpdate: true });
        let applied = false;
        if (!set) {
          applied = await tx.preferences.insert(
            ref,
            input.propertyId,
            defaultPreferenceMatrix('member', input.after),
            input.memberVersion,
            null,
          );
          if (!applied) return abort(versionConflict('preferences'));
        } else if (
          // R16 (OQ-361): a set the recipient saved directly is authoritative; mirrors stop for that recipient.
          set.directEditedAt === null &&
          input.before.email !== input.after.email &&
          (set.mirroredMemberVersion === null || input.memberVersion > set.mirroredMemberVersion)
        ) {
          const next = mirrorLegacyPrefs(completeMatrix('member', set.entries), input.before, input.after);
          applied = await tx.preferences.replace(ref, input.propertyId, next, set.version, input.memberVersion, null);
          if (!applied) return abort(versionConflict('preferences'));
        }
        if (applied)
          await tx.audit.record({
            action: 'communications.preferences.mirrored',
            entityType: 'notification_preference',
            entityId: input.memberId,
            tenantId: input.tenantId,
            propertyId: input.propertyId,
            ...systemAudit,
            before: { email: input.before.email },
            after: { email: input.after.email, memberVersion: input.memberVersion },
          });
        await tx.inbox.record(input.consumer, input.eventId, input.tenantId);
        return ok({ duplicate: false, applied });
      }),
    );
  }
}

// ---------------------------------------------------------------- OQ-360 backfill ----------------------------------------------

export interface BackfillOutcome {
  /** True when the tenant's completion marker was there: nothing was read. */
  readonly alreadyDone: boolean;
  readonly seeded: number;
  readonly pages: number;
}

/**
 * R15 (OQ-360, owner ruling 2026-12-11): the one-shot backfill of members created before slice 2 (their
 * `residency.member.created.v1` carried no flags or was never consumed). It pages the tenant's members through Residency's
 * published `membersForPreferenceBackfill` (keyset by id) and seeds each through `PreferenceSeeder.memberCreated` under the
 * consumer `communications.preferences-backfill` with the member id as the deterministic event id, so a rerun, an interrupted
 * run resumed, or a later real member.created is a no-op. Each seed is its own transaction under the tenant's RLS context; the
 * tenant's completion marker (the tenant id under the same consumer) is written last, so a completed tenant reads no page.
 * Cross-tenant enumeration is only the scheduler's ps_system fan-out.
 */
export class PreferenceBackfill {
  private readonly seeder: PreferenceSeeder;
  private readonly pageSize: number;

  constructor(
    private readonly d: Pick<CommunicationsSettingsDeps, 'uow'> & { readonly residency: MemberPreferenceSourceQuery },
    opts: { readonly pageSize?: number } = {},
  ) {
    this.seeder = new PreferenceSeeder(d);
    this.pageSize = opts.pageSize ?? 200;
  }

  /** R25 M4: whether the tenant's completion marker is stored (one indexed read; intake reads only this). */
  async isDone(tenantId: string): Promise<boolean> {
    return this.d.uow.run({ tenantId, propertyId: null, userId: null }, (tx) =>
      tx.inbox.seen(PREFERENCE_BACKFILL_CONSUMER, tenantId),
    );
  }

  async run(tenantId: string): Promise<BackfillOutcome> {
    if (await this.isDone(tenantId)) return { alreadyDone: true, seeded: 0, pages: 0 };
    let after: string | null = null;
    let seeded = 0;
    let pages = 0;
    do {
      const page = await this.d.residency.membersForPreferenceBackfill({ tenantId, after, limit: this.pageSize });
      pages += 1;
      for (const m of page.items) {
        const r = await this.seeder.memberCreated({
          consumer: PREFERENCE_BACKFILL_CONSUMER,
          eventId: m.memberId,
          tenantId,
          propertyId: m.propertyId,
          memberId: m.memberId,
          legacy: { email: m.notificationPrefs.email, sms: m.notificationPrefs.sms, push: m.notificationPrefs.push },
          memberVersion: m.version,
        });
        if (!r.ok) throw new Error(`preference backfill failed for a member: ${r.error.code}`);
        if (r.value.seeded) seeded += 1;
      }
      after = page.next;
    } while (after !== null);
    await this.d.uow.run({ tenantId, propertyId: null, userId: null }, async (tx) => {
      if (!(await tx.inbox.seen(PREFERENCE_BACKFILL_CONSUMER, tenantId)))
        await tx.inbox.record(PREFERENCE_BACKFILL_CONSUMER, tenantId, tenantId);
    });
    return { alreadyDone: false, seeded, pages };
  }
}
