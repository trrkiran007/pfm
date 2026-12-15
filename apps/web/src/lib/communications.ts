/**
 * I7 slice 9 (COM-01..COM-09, COM-15; OQ-338): which communications screens a role is offered, and the closed sets the screens
 * translate. Hiding a screen is never the control (BR-ACC-01): the server decides every read and write, and every rule (channel
 * floor, consent, plan limits, audience counts, quiet hours) is computed by the API (API-04). Nothing here decides an outcome.
 */

export type Role = 'TENANT_ADMIN' | 'PROPERTY_MANAGER' | 'ACCOUNTANT' | 'FRONT_DESK' | 'AUDITOR' | 'CONSUMER' | string;

const has = (roles: readonly Role[], wanted: readonly Role[]) => roles.some((r) => wanted.includes(r));

/** OQ-338: staff who read templates, the delivery log and announcements (the notification_template / message read set). */
export const COMMS_STAFF: readonly Role[] = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR'];
/** OQ-338: only tenant admin and property manager edit templates and the property's channel settings. */
export const COMMS_EDITORS: readonly Role[] = ['TENANT_ADMIN', 'PROPERTY_MANAGER'];
/** R43 / OQ-408: the dues reminder schedule (notification_rule). */
export const REMINDER_EDITORS: readonly Role[] = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT'];
/** OQ-338: accountant and front desk also create and send announcements; the auditor reads. */
export const ANNOUNCEMENT_CREATORS: readonly Role[] = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK'];
/** OQ-338 / BRD matrix: delete (cancel) is tenant admin and property manager. */
export const ANNOUNCEMENT_CANCELLERS: readonly Role[] = ['TENANT_ADMIN', 'PROPERTY_MANAGER'];

export const canReadComms = (roles: readonly Role[]) => has(roles, COMMS_STAFF);
export const canEditComms = (roles: readonly Role[]) => has(roles, COMMS_EDITORS);
export const canEditReminders = (roles: readonly Role[]) => has(roles, REMINDER_EDITORS);
export const canCreateAnnouncements = (roles: readonly Role[]) => has(roles, ANNOUNCEMENT_CREATORS);
export const canCancelAnnouncements = (roles: readonly Role[]) => has(roles, ANNOUNCEMENT_CANCELLERS);
/** BR-COM-06: the tenant's usage is the tenant admin's. */
export const canSeeUsage = (roles: readonly Role[]) => roles.includes('TENANT_ADMIN');
/** OQ-396 / R34: an in-person share is a staff update (tenant admin, property manager). */
export const canShareInvitations = (roles: readonly Role[]) => has(roles, COMMS_EDITORS);

/** Closed sets of API values the screens translate (each has an en.json key under its prefix). */
export const CHANNELS = ['in_app', 'email', 'whatsapp'] as const;
export const MESSAGE_STATUSES = ['queued', 'sent', 'delivered', 'read', 'failed', 'cancelled'] as const;
export const ANNOUNCEMENT_STATUSES = ['draft', 'scheduled', 'sending', 'sent', 'cancelled'] as const;
export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'paused'] as const;
export const CATEGORIES = ['transactional', 'financial', 'announcement', 'staff'] as const;
export const AUDIENCE_KINDS = [
  'property',
  'structure_nodes',
  'unit_types',
  'occupancy_types',
  'defaulters',
  'members',
] as const;
export const OCCUPANCY_TYPES = ['owner', 'tenant_occupant', 'family', 'lessee'] as const;
export const CANCEL_REASONS = ['plan_limit_reached', 'audience_empty', 'too_late'] as const;
/** The notification types of the BRD catalogue a preference row may name (COM-02, COM-08). */
export const NOTIFICATION_TYPES = [
  'invitation',
  'invoice_posted',
  'payment_received',
  'payment_failed',
  'booking_confirmed',
  'booking_reminder',
  'booking_cancelled',
  'approval_needed',
  'announcement',
  'dues_reminder',
  'booking_money',
  'staff_operational',
] as const;

/** A translation key for an API value of a closed set; an unknown value (a newer server) falls back to the raw value's key. */
export function enumKey(prefix: string, value: string | null | undefined): string {
  return `${prefix}.${value ?? 'none'}`;
}

export interface PreferenceEntry {
  readonly type: string;
  readonly category: string;
  readonly channel: string;
  readonly enabled: boolean;
}

export interface PreferenceRow {
  readonly type: string;
  readonly category: string;
  readonly channels: Readonly<Record<string, boolean | undefined>>;
}

/** The preference entries as the server sent them, one row per type in the server's order (no entry is invented). */
export function preferenceRows(entries: readonly PreferenceEntry[]): PreferenceRow[] {
  const rows = new Map<string, { type: string; category: string; channels: Record<string, boolean> }>();
  for (const e of entries) {
    const row = rows.get(e.type) ?? { type: e.type, category: e.category, channels: {} };
    row.channels[e.channel] = e.enabled;
    rows.set(e.type, row);
  }
  return [...rows.values()];
}

/** The changes a save sends: only the cells the user changed from what the server answered. */
export function preferenceChanges(
  original: readonly PreferenceEntry[],
  edited: ReadonlyMap<string, boolean>,
): Array<{ type: string; channel: 'in_app' | 'email' | 'whatsapp'; enabled: boolean }> {
  return original
    .filter((e) => edited.has(cellKey(e.type, e.channel)) && edited.get(cellKey(e.type, e.channel)) !== e.enabled)
    .map((e) => ({
      type: e.type,
      channel: e.channel as 'in_app' | 'email' | 'whatsapp',
      enabled: edited.get(cellKey(e.type, e.channel)) as boolean,
    }));
}

export const cellKey = (type: string, channel: string) => `${type}|${channel}`;

/** "-3, 0, 3" → [-3, 0, 3]; anything not a whole number is left for the server to refuse (no range rule here, API-04). */
export function parseOffsets(text: string): number[] {
  return text
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '')
    .map((s) => (/^-?\d+$/.test(s) ? Number(s) : Number.NaN));
}

/** A `datetime-local` value (wall clock, no zone) as an ISO instant read in the browser's zone, or null when empty or bad. */
export function localInputToIso(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** The audience body for the builder's choice; ids come from the server's lists (no audience is computed here). */
export function audienceOf(
  kind: (typeof AUDIENCE_KINDS)[number],
  picked: readonly string[],
):
  | { kind: 'property' }
  | { kind: 'defaulters' }
  | { kind: 'structure_nodes'; structureNodeIds: string[] }
  | { kind: 'unit_types'; unitTypeIds: string[] }
  | { kind: 'occupancy_types'; occupancyTypes: Array<(typeof OCCUPANCY_TYPES)[number]> }
  | { kind: 'members'; memberIds: string[] } {
  switch (kind) {
    case 'structure_nodes':
      return { kind, structureNodeIds: [...picked] };
    case 'unit_types':
      return { kind, unitTypeIds: [...picked] };
    case 'occupancy_types':
      return {
        kind,
        occupancyTypes: picked.filter((p): p is (typeof OCCUPANCY_TYPES)[number] =>
          (OCCUPANCY_TYPES as readonly string[]).includes(p),
        ),
      };
    case 'members':
      return { kind, memberIds: [...picked] };
    case 'defaulters':
      return { kind };
    default:
      return { kind: 'property' };
  }
}

/** The ids a stored audience carries (to show the builder as saved). */
export function pickedOf(audience: { kind: string } & Record<string, unknown>): string[] {
  const list = audience.structureNodeIds ?? audience.unitTypeIds ?? audience.occupancyTypes ?? audience.memberIds ?? [];
  return Array.isArray(list) ? list.map(String) : [];
}

/** The message a failed cancel shows: a 409 means the announcement went out first (OQ-428: no recall in MVP). */
export function cancelFailureKey(code: string | undefined): string | null {
  return code === 'INVALID_STATE' || code === 'VERSION_CONFLICT' ? 'comms.announcements.cancelLost' : null;
}
