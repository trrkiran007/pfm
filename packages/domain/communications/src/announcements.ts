import {
  defineStateMachine,
  domainError,
  err,
  isUuid,
  ok,
  type DomainError,
  type Result,
} from '@propsquare/shared-kernel';
import { MvpChannels, type ChannelKind } from './channels';
import type { ChannelDecision } from './policy';

/**
 * I7 slice 7 (COM-04, BR-COM-02, BR-COM-05, OQ-326, OQ-327, OQ-335, OQ-336; I7.md "Announcements (COM-04)"): the pure rules of
 * announcements. No clock, randomness or I/O: the instant is passed in.
 */

/** The catalogue key of an announcement (type `announcement`: opt-out applies, quiet hours held). */
export const ANNOUNCEMENT_TEMPLATE_KEY = 'communications.announcement';

// ---------------------------------------------------------------- OQ-335 the machine ----------------------------------------

/** CLAUDE.md section 12 (OQ-335). */
export const AnnouncementStatuses = ['draft', 'scheduled', 'sending', 'sent', 'cancelled'] as const;
export type AnnouncementStatus = (typeof AnnouncementStatuses)[number];

export const isAnnouncementStatus = (value: unknown): value is AnnouncementStatus =>
  typeof value === 'string' && (AnnouncementStatuses as readonly string[]).includes(value);

/**
 * `draft -> scheduled | sending | cancelled`; `scheduled -> sending | cancelled`; `sending -> sent`. Once sending has started
 * nothing cancels it: the fan-out runs to the end, so dispatch never has to withdraw an announcement's queued messages.
 */
export const announcementMachine = defineStateMachine<AnnouncementStatus>('announcement', {
  draft: ['scheduled', 'sending', 'cancelled'],
  scheduled: ['sending', 'cancelled'],
  sending: ['sent'],
  sent: [],
  cancelled: [],
});

/** COM-04: a scheduled announcement is due at or after its time; a past-due one (a missed tick) is caught up. */
export const isAnnouncementDue = (scheduledAt: Date, now: Date): boolean => scheduledAt.getTime() <= now.getTime();

/** COM-04: a scheduled time is in the future and at most this many days ahead (proposed bound). */
export const ANNOUNCEMENT_SCHEDULE_MAX_DAYS = 90;

const invalid = (field: string, message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

export function validateScheduledAt(at: Date, now: Date): Result<Date, DomainError> {
  const t = at.getTime();
  if (!Number.isFinite(t)) return err(invalid('scheduledAt', 'must be an instant'));
  if (t <= now.getTime()) return err(invalid('scheduledAt', 'must be in the future'));
  if (t > now.getTime() + ANNOUNCEMENT_SCHEDULE_MAX_DAYS * 86_400_000)
    return err(invalid('scheduledAt', `must be at most ${ANNOUNCEMENT_SCHEDULE_MAX_DAYS} days ahead`));
  return ok(at);
}

// ---------------------------------------------------------------- COM-04 the audience ----------------------------------------

export const AudienceKinds = [
  'property',
  'structure_nodes',
  'unit_types',
  'occupancy_types',
  'defaulters',
  'members',
] as const;
export type AudienceKind = (typeof AudienceKinds)[number];

/** Residency's occupancy type codes (a published code list; Communications names them, never imports residency). */
export const AudienceOccupancyTypes = ['owner', 'tenant_occupant', 'family', 'lessee'] as const;
export type AudienceOccupancyType = (typeof AudienceOccupancyTypes)[number];

export const AUDIENCE_MAX_STRUCTURE_NODES = 100;
export const AUDIENCE_MAX_UNIT_TYPES = 50;
export const AUDIENCE_MAX_MEMBERS = 1000;
/** OQ-327: defaulters are at least this many days overdue unless the announcement names another minimum. */
export const DEFAULTERS_MIN_DAYS_DEFAULT = 1;
export const DEFAULTERS_MIN_DAYS_MAX = 365;

export type AudienceSpec =
  | { readonly kind: 'property' }
  | { readonly kind: 'structure_nodes'; readonly structureNodeIds: readonly string[] }
  | { readonly kind: 'unit_types'; readonly unitTypeIds: readonly string[] }
  | { readonly kind: 'occupancy_types'; readonly occupancyTypes: readonly AudienceOccupancyType[] }
  | { readonly kind: 'defaulters'; readonly minDaysOverdue: number }
  | { readonly kind: 'members'; readonly memberIds: readonly string[] };

/** The one key each kind may carry besides `kind` (exactly one kind per announcement). */
const LIST_KEY: Readonly<Record<AudienceKind, string | null>> = {
  property: null,
  structure_nodes: 'structureNodeIds',
  unit_types: 'unitTypeIds',
  occupancy_types: 'occupancyTypes',
  defaulters: 'minDaysOverdue',
  members: 'memberIds',
};

function uuidList(raw: unknown, field: string, max: number): Result<string[], DomainError> {
  if (!Array.isArray(raw) || raw.length === 0) return err(invalid(field, 'must list at least one id'));
  if (raw.length > max) return err(invalid(field, `must list at most ${max} ids`));
  for (const id of raw) if (!isUuid(id)) return err(invalid(field, 'every id must be a UUID'));
  return ok([...new Set(raw as string[])].sort());
}

/**
 * COM-04 (OQ-327): the audience of one announcement, exactly one kind. Structure nodes include their descendants (resolved when
 * sending starts); defaulters are at least `minDaysOverdue` days overdue (default 1, BR-BIL-06). Lists are de-duplicated and
 * sorted, so a stored spec compares equal however it was written.
 */
export function parseAudienceSpec(raw: unknown): Result<AudienceSpec, DomainError> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return err(invalid('audience', 'must be an object with a kind'));
  const o = raw as Record<string, unknown>;
  const kind = o.kind;
  if (typeof kind !== 'string' || !(AudienceKinds as readonly string[]).includes(kind))
    return err(invalid('audience.kind', `must be one of ${AudienceKinds.join(', ')}`));
  const k = kind as AudienceKind;
  const allowed = new Set(['kind', ...(LIST_KEY[k] ? [LIST_KEY[k]] : [])]);
  const extra = Object.keys(o).find((key) => !allowed.has(key));
  if (extra) return err(invalid(`audience.${extra}`, `is not part of a ${k} audience (one kind per announcement)`));
  switch (k) {
    case 'property':
      return ok({ kind: 'property' });
    case 'structure_nodes': {
      const ids = uuidList(o.structureNodeIds, 'audience.structureNodeIds', AUDIENCE_MAX_STRUCTURE_NODES);
      return ids.ok ? ok({ kind: k, structureNodeIds: ids.value }) : ids;
    }
    case 'unit_types': {
      const ids = uuidList(o.unitTypeIds, 'audience.unitTypeIds', AUDIENCE_MAX_UNIT_TYPES);
      return ids.ok ? ok({ kind: k, unitTypeIds: ids.value }) : ids;
    }
    case 'occupancy_types': {
      const raw = o.occupancyTypes;
      if (!Array.isArray(raw) || raw.length === 0)
        return err(invalid('audience.occupancyTypes', 'must list at least one occupancy type'));
      for (const t of raw)
        if (!(AudienceOccupancyTypes as readonly unknown[]).includes(t))
          return err(invalid('audience.occupancyTypes', `each must be one of ${AudienceOccupancyTypes.join(', ')}`));
      return ok({ kind: k, occupancyTypes: AudienceOccupancyTypes.filter((t) => raw.includes(t)) });
    }
    case 'defaulters': {
      const n = o.minDaysOverdue ?? DEFAULTERS_MIN_DAYS_DEFAULT;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > DEFAULTERS_MIN_DAYS_MAX)
        return err(
          invalid('audience.minDaysOverdue', `must be a whole number of days from 1 to ${DEFAULTERS_MIN_DAYS_MAX}`),
        );
      return ok({ kind: k, minDaysOverdue: n });
    }
    case 'members': {
      const ids = uuidList(o.memberIds, 'audience.memberIds', AUDIENCE_MAX_MEMBERS);
      return ids.ok ? ok({ kind: k, memberIds: ids.value }) : ids;
    }
  }
}

// ---------------------------------------------------------------- COM-04 content and channels --------------------------------

export const ANNOUNCEMENT_TITLE_MAX = 150;
export const ANNOUNCEMENT_BODY_MAX = 5000;

// Control characters other than a line break or a tab (C0, DEL and C1).
// eslint-disable-next-line no-control-regex
const BODY_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** COM-04: the title (one line) and the body (lines allowed), trimmed, required and bounded. */
export function validateAnnouncementContent(input: {
  readonly title: string;
  readonly body: string;
}): Result<{ readonly title: string; readonly body: string }, DomainError> {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (title.length === 0) return err(invalid('title', 'is required'));
  if (title.length > ANNOUNCEMENT_TITLE_MAX)
    return err(invalid('title', `must be at most ${ANNOUNCEMENT_TITLE_MAX} characters`));
  if (LINE_CONTROL.test(title)) return err(invalid('title', 'must be one line of text'));
  if (body.length === 0) return err(invalid('body', 'is required'));
  if (body.length > ANNOUNCEMENT_BODY_MAX)
    return err(invalid('body', `must be at most ${ANNOUNCEMENT_BODY_MAX} characters`));
  if (BODY_CONTROL.test(body)) return err(invalid('body', 'must be text'));
  return ok({ title, body });
}

/** COM-04: the channels an announcement is sent on: a non-empty set of the MVP channels, in canonical order. */
export function validateAnnouncementChannels(raw: readonly string[]): Result<ChannelKind[], DomainError> {
  if (!Array.isArray(raw) || raw.length === 0) return err(invalid('channels', 'must name at least one channel'));
  for (const c of raw)
    if (!(MvpChannels as readonly string[]).includes(c))
      return err(invalid('channels', `${String(c)} is not a channel an announcement can use`));
  return ok(MvpChannels.filter((c) => raw.includes(c)));
}

// ---------------------------------------------------------------- OQ-326 attachments ----------------------------------------

export const ANNOUNCEMENT_ATTACHMENTS_MAX = 3;
export const ANNOUNCEMENT_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export const ANNOUNCEMENT_FILE_NAME_MAX = 120;
export const AnnouncementAttachmentTypes = ['application/pdf', 'image/png', 'image/jpeg'] as const;
export type AnnouncementAttachmentType = (typeof AnnouncementAttachmentTypes)[number];
/** How many leading bytes the confirm step reads to decide the type. */
export const ATTACHMENT_SNIFF_BYTES = 8;

const MAGIC: ReadonlyArray<readonly [AnnouncementAttachmentType, readonly number[]]> = [
  ['application/pdf', [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ['image/jpeg', [0xff, 0xd8, 0xff]],
];

/** OQ-326: the type the leading bytes show (PDF `%PDF-`, the PNG signature, JPEG SOI); null for anything else. */
export function sniffAttachmentType(prefix: Uint8Array): AnnouncementAttachmentType | null {
  for (const [type, magic] of MAGIC)
    if (prefix.length >= magic.length && magic.every((b, i) => prefix[i] === b)) return type;
  return null;
}

export const isAttachmentType = (value: unknown): value is AnnouncementAttachmentType =>
  typeof value === 'string' && (AnnouncementAttachmentTypes as readonly string[]).includes(value);

/** OQ-326: what an upload request may name; `confirmedCount` is the announcement's confirmed files so far. */
export function validateAttachmentRequest(input: {
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly fileName: string;
  readonly confirmedCount: number;
}): Result<
  { readonly contentType: AnnouncementAttachmentType; readonly sizeBytes: number; readonly fileName: string },
  DomainError
> {
  if (!isAttachmentType(input.contentType))
    return err(invalid('contentType', `must be one of ${AnnouncementAttachmentTypes.join(', ')}`));
  const size = input.sizeBytes;
  if (!Number.isInteger(size) || size < 1 || size > ANNOUNCEMENT_ATTACHMENT_MAX_BYTES)
    return err(invalid('sizeBytes', 'must be from 1 byte to 5 MB'));
  const name = typeof input.fileName === 'string' ? input.fileName.trim() : '';
  if (
    name.length === 0 ||
    name.length > ANNOUNCEMENT_FILE_NAME_MAX ||
    /[/\\]/.test(name) ||
    name.startsWith('.') ||
    LINE_CONTROL.test(name)
  )
    return err(invalid('fileName', `must be a plain file name of at most ${ANNOUNCEMENT_FILE_NAME_MAX} characters`));
  if (input.confirmedCount >= ANNOUNCEMENT_ATTACHMENTS_MAX)
    return err(invalid('attachments', `an announcement carries at most ${ANNOUNCEMENT_ATTACHMENTS_MAX} files`));
  return ok({ contentType: input.contentType, sizeBytes: size, fileName: name });
}

export type StoredAttachmentCheck =
  | { readonly kind: 'ok' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid'; readonly reason: 'type' | 'size' | 'content' };

/**
 * OQ-326 (confirm): the stored object must exist, carry the declared type, be within the size limit, and its leading bytes must
 * show that same type (a renamed executable is refused).
 */
export function checkStoredAttachment(
  declared: { readonly contentType: AnnouncementAttachmentType; readonly sizeBytes: number },
  stored: { readonly contentType: string; readonly sizeBytes: number } | null,
  prefix: Uint8Array | null,
): StoredAttachmentCheck {
  if (!stored) return { kind: 'missing' };
  if (stored.contentType !== declared.contentType) return { kind: 'invalid', reason: 'type' };
  if (
    !Number.isInteger(stored.sizeBytes) ||
    stored.sizeBytes < 1 ||
    stored.sizeBytes > ANNOUNCEMENT_ATTACHMENT_MAX_BYTES
  )
    return { kind: 'invalid', reason: 'size' };
  if (!prefix || sniffAttachmentType(prefix) !== declared.contentType) return { kind: 'invalid', reason: 'content' };
  return { kind: 'ok' };
}

// ---------------------------------------------------------------- BR-COM-02 the key ----------------------------------------

const SOURCE_PREFIX = 'announcement:';
const SOURCE_RE = /^announcement:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** BR-COM-02: the source key of an announcement's notices (its UUID only, ADR-0008). */
export const announcementSourceKey = (announcementId: string): string => `${SOURCE_PREFIX}${announcementId}`;

export const isAnnouncementSourceKey = (value: unknown): value is string =>
  typeof value === 'string' && SOURCE_RE.test(value);

export function parseAnnouncementSourceKey(value: string): string | null {
  return SOURCE_RE.exec(value)?.[1] ?? null;
}

/**
 * BR-COM-02: one message per (announcement, member, channel): the message's unique key is (tenant, source key, recipient key,
 * channel), and the in-app item's (tenant, source key, recipient key).
 */
export function announcementDeliveryKey(
  announcementId: string,
  memberId: string,
  channel: ChannelKind,
): { readonly sourceEventId: string; readonly recipientKey: string; readonly channel: ChannelKind } {
  return { sourceEventId: announcementSourceKey(announcementId), recipientKey: `member:${memberId}`, channel };
}

// ---------------------------------------------------------------- OQ-336 the plan limit ----------------------------------------

/** OQ-336: at or above 100% of the monthly plan volume an announcement is refused (422); null limit: never. */
export function announcementQuotaDecision(total: number, limit: number | null): Result<void, DomainError> {
  if (limit !== null && total >= limit)
    return err(
      domainError('PLAN_LIMIT_REACHED', "The month's notification volume of the plan is used up", [
        { limit: 'monthlyNotifications' },
      ]),
    );
  return ok(undefined);
}

// ---------------------------------------------------------------- BR-COM-05 the preview ----------------------------------------

export interface AudienceChannelCounts {
  readonly recipients: number;
  readonly channels: Readonly<Record<(typeof MvpChannels)[number], number>>;
}

/**
 * BR-COM-05, COM-06 (audience preview): how many recipients and, per channel, how many of them the policy reaches (allowed now,
 * or held by quiet hours and sent later); a skipped channel (opted out, no consent, no contact, not offered) is not counted.
 * Counts only, never a name.
 */
export function countAudienceChannels(perRecipient: readonly (readonly ChannelDecision[])[]): AudienceChannelCounts {
  const channels = { in_app: 0, email: 0, whatsapp: 0 };
  for (const decisions of perRecipient)
    for (const d of decisions)
      if (d.outcome !== 'skipped' && (MvpChannels as readonly string[]).includes(d.channel))
        channels[d.channel as keyof typeof channels] += 1;
  return { recipients: perRecipient.length, channels };
}
