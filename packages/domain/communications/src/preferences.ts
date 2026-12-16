import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';
import { MvpChannels, type ChannelKind } from './channels';
import { NOTIFICATION_TYPE_CATEGORY, isFinancialType, isNotificationType } from './categories';
import { NotificationTypes, type NotificationType } from './notice-catalogue';

/**
 * COM-06 (I7.md "Policy"; OQ-324, OQ-329, OQ-330): a recipient's preferences per channel and notification type. Communications
 * owns them (OQ-329). A member (a resident) has the consumer types; a user (staff, or a person addressed as a user) has every
 * type. The invitation is sent before the person exists, so it is never a preference.
 */
export const PreferenceChannels = MvpChannels;
export type PreferenceChannel = (typeof PreferenceChannels)[number];

export const RecipientKinds = ['member', 'user'] as const;
export type RecipientKind = (typeof RecipientKinds)[number];

export interface PreferenceEntry {
  readonly type: NotificationType;
  readonly channel: PreferenceChannel;
  readonly enabled: boolean;
}

export interface PreferenceChange {
  readonly type: string;
  readonly channel: string;
  readonly enabled: boolean;
}

/** OQ-330: WhatsApp consent is given or withdrawn with the request that turns WhatsApp on or off. */
export type ConsentAction = 'grant' | 'revoke';

/** OQ-329: the I2 member flags (MEM-01, MEM-08). */
export interface LegacyNotificationPrefs {
  readonly email: boolean;
  readonly sms: boolean;
  readonly push: boolean;
}

export function preferenceTypesFor(kind: RecipientKind): readonly NotificationType[] {
  return NotificationTypes.filter(
    (t) => t !== 'invitation' && (kind === 'user' || NOTIFICATION_TYPE_CATEGORY[t] !== 'staff'),
  );
}

/** OQ-330: email and in-app on, WhatsApp off. */
export const defaultPreference = (channel: ChannelKind): boolean => channel === 'in_app' || channel === 'email';

/**
 * The full matrix of a recipient with the defaults, in type then channel order. OQ-329: a member seeded with the I2 flags takes
 * `email` for every email entry; SMS and push have no MVP channel (COM-10, COM-11 are R1), so they change nothing.
 */
export function defaultPreferenceMatrix(kind: RecipientKind, legacy?: LegacyNotificationPrefs): PreferenceEntry[] {
  const out: PreferenceEntry[] = [];
  for (const type of preferenceTypesFor(kind))
    for (const channel of PreferenceChannels)
      out.push({
        type,
        channel,
        enabled: channel === 'email' && legacy ? legacy.email : defaultPreference(channel),
      });
  return out;
}

/** The recipient's choice for a type and channel: the stored entry, else the default. COM-06: in-app of a financial type is on. */
export function effectivePreference(
  entries: readonly PreferenceEntry[],
  type: NotificationType,
  channel: ChannelKind,
): boolean {
  if (channel === 'in_app' && isFinancialType(type)) return true;
  const e = entries.find((x) => x.type === type && x.channel === channel);
  return e ? e.enabled : defaultPreference(channel);
}

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);
const consentRequired = (): DomainError =>
  domainError('WHATSAPP_CONSENT_REQUIRED', 'WhatsApp messages need your consent, given with this change (OQ-330)');

/**
 * COM-06: apply a recipient's changes to their matrix. Refused: an unknown or not offered type or channel, a repeated entry
 * (400); in-app off for a financial type (422 FINANCIAL_NOTICE_CHANNEL_REQUIRED, the floor); WhatsApp turned on without a grant
 * in the same request, or together with a revoke (422 WHATSAPP_CONSENT_REQUIRED). A revoke turns every WhatsApp entry off.
 */
export function applyPreferenceChanges(
  kind: RecipientKind,
  current: readonly PreferenceEntry[],
  changes: readonly PreferenceChange[],
  consent: ConsentAction | null,
): Result<PreferenceEntry[], DomainError> {
  const offered = new Set<string>(preferenceTypesFor(kind));
  const seen = new Set<string>();
  for (const [i, c] of changes.entries()) {
    if (!isNotificationType(c.type) || !offered.has(c.type))
      return err(invalid(`changes[${i}].type`, 'is not a notification type you can set'));
    if (!(PreferenceChannels as readonly string[]).includes(c.channel))
      return err(invalid(`changes[${i}].channel`, 'is not a channel you can set'));
    const key = `${c.type}|${c.channel}`;
    if (seen.has(key)) return err(invalid(`changes[${i}]`, 'repeats an earlier change'));
    seen.add(key);
    if (c.channel === 'in_app' && !c.enabled && isFinancialType(c.type))
      return err(
        domainError(
          'FINANCIAL_NOTICE_CHANNEL_REQUIRED',
          'Invoice and receipt notices always reach your in-app notifications; in-app cannot be turned off for them',
          [{ type: c.type, channel: c.channel }],
        ),
      );
  }
  const byKey = new Map(changes.map((c) => [`${c.type}|${c.channel}`, c.enabled]));
  const base = current.length > 0 ? current : defaultPreferenceMatrix(kind);
  const next: PreferenceEntry[] = base.map((e) => {
    const wanted = byKey.get(`${e.type}|${e.channel}`);
    return wanted === undefined ? e : { ...e, enabled: wanted };
  });
  for (const [i, e] of next.entries()) {
    if (e.channel !== 'whatsapp' || !e.enabled) continue;
    const was = base[i]?.enabled === true;
    if (consent === 'revoke' && byKey.get(`${e.type}|${e.channel}`) === true) return err(consentRequired());
    if (!was && consent !== 'grant') return err(consentRequired());
  }
  const out = consent === 'revoke' ? next.map((e) => (e.channel === 'whatsapp' ? { ...e, enabled: false } : e)) : next;
  return ok(out);
}

/**
 * OQ-329 (expand step): a member's I2 flags changed through `PATCH /me/profile` or the staff edit. A changed `email` sets every
 * email entry; an unchanged one leaves the matrix as it is (so a per-type choice survives an unrelated profile edit). SMS and push
 * have no MVP channel and are ignored.
 */
export function mirrorLegacyPrefs(
  current: readonly PreferenceEntry[],
  before: LegacyNotificationPrefs,
  after: LegacyNotificationPrefs,
): PreferenceEntry[] {
  if (before.email === after.email) return [...current];
  return current.map((e) => (e.channel === 'email' ? { ...e, enabled: after.email } : e));
}

/** NFR-10: one recorded consent action (append-only history). */
export interface ConsentRecord {
  readonly action: 'granted' | 'revoked';
  readonly at: Date;
}

/** The latest action wins; at the same instant a later record wins. No record means no consent. */
export function currentConsent(records: readonly ConsentRecord[]): boolean {
  let latest: ConsentRecord | null = null;
  for (const r of records) if (!latest || r.at.getTime() >= latest.at.getTime()) latest = r;
  return latest?.action === 'granted';
}
