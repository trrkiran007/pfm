import { MvpChannels, type ChannelKind } from './channels';
import type { QuietHoursBypass } from './categories';
import type { NotificationType } from './notice-catalogue';
import { effectivePreference, type PreferenceEntry } from './preferences';

/**
 * BR-COM-01 (I7.md "Policy"): per channel, the first failing check is recorded as the skip reason, in this order. The property
 * enables the channel, the plan allows it, the property's template offers the type (COM-08), the recipient opted in (COM-06),
 * then for WhatsApp a recorded consent (OQ-330), then a contact point. Quiet hours (COM-09) come last.
 */
export const POLICY_SKIP_ORDER = [
  'channel_disabled_property',
  'channel_not_in_plan',
  'type_not_offered',
  'opted_out',
  'no_consent',
  'no_contact',
] as const;
export type PolicySkipReason = (typeof POLICY_SKIP_ORDER)[number];

/** COM-09: the property's quiet-hours window ('HH:MM' local times) and the stored bypass list (OQ-325). */
export interface QuietHoursInput {
  readonly bypass: QuietHoursBypass;
  readonly window: { readonly start: string; readonly end: string; readonly timeZone: string } | null;
}

export interface PolicyInput {
  readonly type: NotificationType;
  readonly templateKey: string;
  /** The channels to decide, in order: the key's channels, or the one a producer restricted the request to (ADR-0018). */
  readonly channels: readonly ChannelKind[];
  /** COM-08: the channels the property enables and the types its template offers (copied `notificationTypes`). */
  readonly property: { readonly enabledChannels: readonly string[]; readonly notificationTypes: readonly string[] };
  /** The plan's `enabledChannels`. */
  readonly plan: { readonly enabledChannels: readonly string[] };
  /** The recipient's stored preferences; a missing entry takes the default (OQ-330). */
  readonly preferences: readonly PreferenceEntry[];
  /** OQ-330: the recipient's current WhatsApp consent. */
  readonly consent: { readonly whatsapp: boolean };
  /** Whether a contact point exists per external channel (the contact itself is never passed to the policy). */
  readonly contacts: { readonly email: boolean; readonly whatsapp: boolean };
  /** Null when the property has no quiet hours or the flag `com.quiet_hours` is off. */
  readonly quietHours: QuietHoursInput | null;
  readonly now: Date;
}

export type ChannelDecision =
  | { readonly channel: ChannelKind; readonly outcome: 'allowed' }
  | { readonly channel: ChannelKind; readonly outcome: 'held'; readonly heldUntil: Date }
  | { readonly channel: ChannelKind; readonly outcome: 'skipped'; readonly reason: PolicySkipReason };

const isMvp = (c: ChannelKind): boolean => (MvpChannels as readonly string[]).includes(c);

function hasContact(input: PolicyInput, channel: ChannelKind): boolean {
  if (channel === 'in_app') return true;
  if (channel === 'email') return input.contacts.email;
  if (channel === 'whatsapp') return input.contacts.whatsapp;
  return false;
}

/**
 * COM-09 / BR-COM-05: the instant a message is held until, or null to send now. I7 slice 2 keeps the parameter shape only and
 * never holds; slice 8 builds the window behind the flag `com.quiet_hours` (P1, never blocking slices 0 to 7).
 */
function quietHoursHold(_input: PolicyInput): Date | null {
  return null;
}

function skipReason(input: PolicyInput, channel: ChannelKind): PolicySkipReason | null {
  // R14 m1 (OQ-359): in-app is always enabled and never plan-gated (a property cannot switch it off; COM-06 floor).
  if (channel !== 'in_app') {
    if (!isMvp(channel) || !input.property.enabledChannels.includes(channel)) return 'channel_disabled_property';
    if (!input.plan.enabledChannels.includes(channel)) return 'channel_not_in_plan';
  }
  if (!input.property.notificationTypes.includes(input.type)) return 'type_not_offered';
  if (!effectivePreference(input.preferences, input.type, channel)) return 'opted_out';
  if (channel === 'whatsapp' && !input.consent.whatsapp) return 'no_consent';
  if (!hasContact(input, channel)) return 'no_contact';
  return null;
}

/**
 * BR-COM-01, BR-COM-05, COM-06, COM-08 (pure): the decision for each candidate channel. Metering never takes part: a
 * transactional message is never blocked by the plan's volume (BR-COM-06, OQ-336).
 */
export function decideChannels(input: PolicyInput): ChannelDecision[] {
  return input.channels.map((channel): ChannelDecision => {
    const reason = skipReason(input, channel);
    if (reason) return { channel, outcome: 'skipped', reason };
    const heldUntil = quietHoursHold(input);
    return heldUntil ? { channel, outcome: 'held', heldUntil } : { channel, outcome: 'allowed' };
  });
}
