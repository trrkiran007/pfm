/**
 * Notification port (OQ-12). Contexts send through this port; the real channels (email, SMS, push) bind in I7.
 * Until then the platform's fake adapter records deliveries so tests can assert "residents are notified".
 * I7 (ADR-0018): the port widens additively with the WhatsApp channel (COM-15) and a staff audience (OQ-332). In I7 slice 3
 * the notifiers move to their unit of work's `tx.notifications.request(...)`, which writes
 * `<context>.notification.requested.v1` to the context's own outbox (OQ-342), and stop using this port.
 *
 * Privacy: a request carries ids and template data only, never addresses or numbers. The adapter resolves the
 * recipient's contact points itself, and nothing in this port may be logged with personal data (CLAUDE.md section 10).
 */

import { isLocalDate, isUuid, type Permission } from '@propsquare/shared-kernel';
import type { EventOutbox } from './outbox';

/**
 * A user, a member, or (I7, OQ-332) every staff member holding `staffPermission` in the request's property; Communications
 * expands the staff audience to users at intake.
 */
export type NotificationRecipient =
  | { readonly userId: string }
  | { readonly memberId: string }
  | {
      readonly staffPermission: Permission;
      /** OQ-392 (R32 m1, additive): further permissions; anyone holding any of them, each person told once. */
      readonly alsoPermissions?: readonly Permission[];
      /** OQ-393 (R35, additive): only grants of these roles count (the approver roles of the approval asked for). */
      readonly staffRoles?: readonly string[];
      /** OQ-393 (R35, additive): users left out (the recorder of the payment). */
      readonly exceptUserIds?: readonly string[];
    };

/** Port channels. `whatsapp` is appended in I7 (COM-15); earlier channels keep their place. */
export const NotificationChannels = ['email', 'sms', 'push', 'in_app', 'whatsapp'] as const;
export type NotificationChannel = (typeof NotificationChannels)[number];

export const DEFAULT_NOTIFICATION_CHANNEL: NotificationChannel = 'in_app';

/** Template data: identifiers, dates, counts and short non-personal values only. */
export type NotificationData = Readonly<Record<string, string | number | boolean | null>>;

export interface NotificationRequest {
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly recipient: NotificationRecipient;
  /** Stable template key, e.g. `booking.reminder.24h`. Templates themselves arrive in I7. */
  readonly templateKey: string;
  /** Channel hint; the adapter may choose another channel the recipient allows. */
  readonly channel?: NotificationChannel;
  readonly data: NotificationData;
  /** Event id (or command id) that caused the notification. Dedupe key part (BR-COM-02). */
  readonly idempotencyKey: string;
  /** I7 slice 3 (PRP-07): the unit the notice concerns, for the unit's communication log. */
  readonly unitId?: string | null;
}

export interface NotificationOutcome {
  /** `duplicate`: the same (idempotency key, recipient, channel) was already delivered; nothing was sent again. */
  readonly status: 'sent' | 'duplicate';
  readonly deliveryId: string;
}

/** Port. Adapters throw on transport failure; the caller's job retries (BR-COM-04). */
export interface NotificationPort {
  send(request: NotificationRequest): Promise<NotificationOutcome>;
}

/** BR-COM-02 shape: one delivery per (event, recipient, channel). */
export function notificationDedupeKey(request: NotificationRequest): string {
  const r = request.recipient;
  const recipient =
    'userId' in r ? `user:${r.userId}` : 'memberId' in r ? `member:${r.memberId}` : `staff:${r.staffPermission}`;
  return [request.idempotencyKey, recipient, request.channel ?? DEFAULT_NOTIFICATION_CHANNEL].join('|');
}

// ---------------------------------------------------------------- I7 slice 3: the request writer (OQ-342) ----------------------

/**
 * I7 slice 3 (OQ-342, owner ruling R3; ADR-0018 "Request"): a producing context requests a notice through its own unit of work,
 * `tx.notifications.request(...)`, in the same transaction as its inbox row or state change. The writer appends
 * `<context>.notification.requested.v1` to that context's outbox; nothing leaves the process inside the transaction. A non-null
 * channel restricts the request to it; none means every channel the BR-COM-01 policy allows (architect M4).
 */
export interface NotificationRequestWriter {
  request(request: NotificationRequest): Promise<void>;
}

const TEMPLATE_KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_-]*)+$/;
const SOURCE_KEY_RE = /^[A-Za-z0-9:._-]+$/;
const DATA_KEY_RE = /^[a-z][A-Za-z0-9]{0,63}$/;
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const PAISE_RE = /^(0|[1-9]\d{0,18})$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const PERMISSION_RE = /^[a-z][a-z_]*(\.[a-z][a-z_]*)*:(create|read|update|delete|approve|request)$/;
const BIGINT_MAX = BigInt('9223372036854775807');
const ROLE_CODE_RE = /^[A-Z][A-Z_]{1,31}$/;
const optionalList = (v: unknown, max: number, item: (x: unknown) => boolean): boolean =>
  v === undefined || (Array.isArray(v) && v.length <= max && v.every(item));

/** OQ-341 (owner ruling R2): the value a data key may hold, by its suffix; any other key holds a lower-case code. */
function dataValueAllowed(key: string, value: unknown): boolean {
  if (value === null) return true;
  if (/Id$/.test(key)) return isUuid(value);
  if (/Minor$/.test(key)) return typeof value === 'string' && PAISE_RE.test(value) && BigInt(value) <= BIGINT_MAX;
  if (/At$/.test(key)) return typeof value === 'string' && ISO_UTC_RE.test(value) && !Number.isNaN(Date.parse(value));
  if (/Date$/.test(key)) return isLocalDate(value);
  if (/(Hours|Count|Version)$/.test(key)) return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  return typeof value === 'string' && CODE_RE.test(value);
}

/**
 * ADR-0018 "Producers parse strictly": the same rules as the contract's `NotificationRequestedPayloadSchema` (a parity test in
 * the communications infrastructure pins them). Null when the request may be written, otherwise why not (no value is echoed).
 */
export function checkNotificationRequest(request: NotificationRequest): string | null {
  if (
    typeof request.templateKey !== 'string' ||
    request.templateKey.length > 100 ||
    !TEMPLATE_KEY_RE.test(request.templateKey)
  )
    return 'templateKey must be a lower-case dotted template key';
  const key = request.idempotencyKey;
  if (typeof key !== 'string' || key.length < 1 || key.length > 200 || !SOURCE_KEY_RE.test(key))
    return 'idempotencyKey must be an id-like key';
  const r = request.recipient as Record<string, unknown>;
  if ('staffPermission' in r) {
    if (typeof r.staffPermission !== 'string' || !PERMISSION_RE.test(r.staffPermission))
      return 'staffPermission must be a permission';
    if (!optionalList(r.alsoPermissions, 4, (p) => typeof p === 'string' && PERMISSION_RE.test(p)))
      return 'alsoPermissions must be at most 4 permissions';
    if (!optionalList(r.staffRoles, 6, (p) => typeof p === 'string' && ROLE_CODE_RE.test(p)))
      return 'staffRoles must be at most 6 role codes';
    if (!optionalList(r.exceptUserIds, 5, isUuid)) return 'exceptUserIds must be at most 5 UUIDs';
    if (request.propertyId === null) return 'a staff audience needs a property (OQ-332)';
  } else if ('memberId' in r) {
    if (!isUuid(r.memberId)) return 'memberId must be a UUID';
  } else if (!('userId' in r) || !isUuid(r.userId)) return 'recipient must be a member, a user or a staff audience';
  if (request.unitId !== undefined && request.unitId !== null && !isUuid(request.unitId))
    return 'unitId must be a UUID';
  if (request.channel !== undefined && request.channel !== null && !NotificationChannels.includes(request.channel))
    return 'channel is not a channel';
  const keys = Object.keys(request.data);
  if (keys.length > 50) return 'at most 50 template data fields';
  for (const k of keys)
    if (!DATA_KEY_RE.test(k) || !dataValueAllowed(k, request.data[k]))
      return `template data key ${DATA_KEY_RE.test(k) ? k : '(invalid key)'} is not allowed under the key suffix rule (OQ-341)`;
  return null;
}

/** The shared `<context>.notification.requested.v1` payload (packages/contracts/events/communications.ts). */
export function notificationRequestedPayload(request: NotificationRequest): Record<string, unknown> {
  const r = request.recipient;
  return {
    templateKey: request.templateKey,
    idempotencyKey: request.idempotencyKey,
    recipient:
      'memberId' in r
        ? { kind: 'member', memberId: r.memberId }
        : 'userId' in r
          ? { kind: 'user', userId: r.userId }
          : {
              kind: 'staff',
              permission: r.staffPermission,
              ...(r.alsoPermissions?.length ? { alsoPermissions: [...r.alsoPermissions] } : {}),
              ...(r.staffRoles?.length ? { roles: [...r.staffRoles] } : {}),
              ...(r.exceptUserIds?.length ? { exceptUserIds: [...r.exceptUserIds] } : {}),
            },
    channel: request.channel ?? null,
    unitId: request.unitId ?? null,
    data: { ...request.data },
  };
}

/** OQ-342: the writer bound to a context's outbox and its request event type; the aggregate is a fresh request id. */
export class OutboxNotificationRequestWriter implements NotificationRequestWriter {
  constructor(
    private readonly outbox: EventOutbox,
    private readonly eventType: string,
    private readonly ids: { next(): string },
  ) {}

  async request(request: NotificationRequest): Promise<void> {
    const problem = checkNotificationRequest(request);
    if (problem) throw new Error(`notice request refused: ${problem}`);
    await this.outbox.append({
      type: this.eventType,
      tenantId: request.tenantId,
      propertyId: request.propertyId,
      aggregateId: this.ids.next(),
      payload: notificationRequestedPayload(request),
    });
  }
}
