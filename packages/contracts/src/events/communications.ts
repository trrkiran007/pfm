import { UuidSchema } from '../common';
import { z } from '../zod';
import { EventEnvelopeSchema } from './envelope';
import { CalendarDate, CanonicalPaise } from './paise';

/**
 * I7 slice 0 (ADR-0018, ADR-0006, OQ-128, OQ-332, BR-COM-02): the notification request a producing context writes to its own
 * outbox, in the same transaction as the change that causes it. The communications intake consumer turns it into a
 * notification and messages. One payload schema is shared by every producer. The envelope's `aggregateId` is the request id.
 *
 * Privacy (CLAUDE.md section 10): ids, the template key, codes, dates, counts and digit-string paise only. Never a name, a
 * contact point, a document number (ADR-0008), a secret (OTPs and invitations go through SecretMessageCommand, OQ-331) or free
 * text. Producers parse strictly; the intake consumer parses leniently (OQ-128). Changes are additive only.
 */
export const BOOKINGS_NOTIFICATION_REQUESTED_V1 = 'bookings.notification.requested.v1';
export const RECEIVABLES_NOTIFICATION_REQUESTED_V1 = 'receivables.notification.requested.v1';
/** Non-secret identity notices only. */
export const IDENTITY_NOTIFICATION_REQUESTED_V1 = 'identity.notification.requested.v1';

const NOTIFICATION_REQUESTED_TYPES = [
  BOOKINGS_NOTIFICATION_REQUESTED_V1,
  RECEIVABLES_NOTIFICATION_REQUESTED_V1,
  IDENTITY_NOTIFICATION_REQUESTED_V1,
] as const;
export type NotificationRequestedType = (typeof NOTIFICATION_REQUESTED_TYPES)[number];

export const isNotificationRequestedType = (type: string): type is NotificationRequestedType =>
  (NOTIFICATION_REQUESTED_TYPES as readonly string[]).includes(type);

/** COM-01: the channel hint. MVP: in_app, email, whatsapp (COM-15); sms and push are R1 shape. */
export const NotificationChannelHintSchema = z.enum(['in_app', 'email', 'whatsapp', 'sms', 'push']);

/** The template-key shape; the communications domain holds the same expression (parity test in its infrastructure). */
export const NOTIFICATION_TEMPLATE_KEY_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_-]*)+$/;
const TemplateKeySchema = z
  .string()
  .max(100)
  .regex(NOTIFICATION_TEMPLATE_KEY_RE, 'must be a lower-case dotted template key');

/** BR-COM-02: the causing event id, or that id with a suffix where a notifier keys per channel (`<eventId>:email`). */
const SourceKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9:._-]+$/, 'must be an id-like key');

/**
 * `resource:action` as in the shared-kernel permissions (OQ-332). The contract checks the shape only; intake checks the
 * permission against the shared-kernel list and records `unknown_permission` as a skip reason (architect m11).
 */
export const NOTIFICATION_PERMISSION_RE = /^[a-z][a-z_]*(\.[a-z][a-z_]*)*:(create|read|update|delete|approve|request)$/;
const PermissionSchema = z.string().regex(NOTIFICATION_PERMISSION_RE, 'must be a permission');

const recipientSchema = (strict: boolean) => {
  const shape = <T extends z.ZodRawShape>(s: T) => (strict ? z.object(s).strict() : z.object(s).strip());
  return z.discriminatedUnion('kind', [
    shape({ kind: z.literal('member'), memberId: UuidSchema }),
    shape({ kind: z.literal('user'), userId: UuidSchema }),
    // OQ-392 / OQ-393 (R32 m1, R35; additive): any of up to 4 further permissions (each person once), only grants of the named
    // roles, and never the excluded users (the recorder of a payment awaiting confirmation).
    shape({
      kind: z.literal('staff'),
      permission: PermissionSchema,
      alsoPermissions: z.array(PermissionSchema).min(1).max(4).optional(),
      roles: z
        .array(z.string().regex(/^[A-Z][A-Z_]{1,31}$/, 'must be a role code'))
        .min(1)
        .max(6)
        .optional(),
      exceptUserIds: z.array(UuidSchema).min(1).max(5).optional(),
    }),
  ]);
};

/**
 * Owner ruling OQ-341 (R2): template data is an allowlist by key suffix, with no key denylist. `null` is an absent fact under any
 * key (the I3 to I6 notifiers send optional facts as null). Booleans, nested values and free text are refused.
 */
const DataKeySchema = z.string().regex(/^[a-z][A-Za-z0-9]{0,63}$/, 'must be a camelCase key');
const NonNegativeInt = z.number().int().min(0);
const CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const DATA_VALUE_BY_SUFFIX: ReadonlyArray<readonly [RegExp, z.ZodTypeAny]> = [
  [/Id$/, UuidSchema],
  [/Minor$/, CanonicalPaise],
  [/At$/, z.string().datetime()],
  [/Date$/, CalendarDate],
  [/(Hours|Count|Version)$/, NonNegativeInt],
];
const CodeSchema = z.string().regex(CODE_RE, 'must be a lower-case code');

/** The schema a data value must satisfy under its key (exported for the intake consumer's own checks). */
export function notificationDataValueSchema(key: string): z.ZodTypeAny {
  return DATA_VALUE_BY_SUFFIX.find(([re]) => re.test(key))?.[1] ?? CodeSchema;
}

const DataSchema = z
  .record(DataKeySchema, z.unknown())
  .superRefine((d, ctx) => {
    const keys = Object.keys(d);
    if (keys.length > 50) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'at most 50 template data fields' });
    for (const key of keys) {
      const value = d[key];
      if (value === null) continue;
      const parsed = notificationDataValueSchema(key).safeParse(value);
      if (!parsed.success)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `not allowed under the key suffix rule (OQ-341)`,
        });
    }
  })
  .transform((d) => d as Record<string, string | number | null>);

const payloadSchema = (strict: boolean) => {
  const shape = {
    templateKey: TemplateKeySchema,
    idempotencyKey: SourceKeySchema,
    recipient: recipientSchema(strict),
    channel: NotificationChannelHintSchema.nullable(),
    /** PRP-07: the unit the notice concerns, for the unit's communication log. */
    unitId: UuidSchema.nullable(),
    data: DataSchema,
  };
  return strict ? z.object(shape).strict() : z.object(shape).strip();
};

/** Producers parse strictly. */
export const NotificationRequestedPayloadSchema = payloadSchema(true);
export type NotificationRequestedPayload = z.infer<typeof NotificationRequestedPayloadSchema>;

const LenientNotificationRequestedPayloadSchema = payloadSchema(false);

/** OQ-128: the intake consumer's parse: keys a later additive change brings are ignored; known fields are still checked. */
export function parseNotificationRequestedLeniently(
  payload: unknown,
): z.SafeParseReturnType<unknown, NotificationRequestedPayload> {
  return LenientNotificationRequestedPayloadSchema.safeParse(payload);
}

export const NOTIFICATION_REQUESTED_EVENT_SCHEMAS = {
  [BOOKINGS_NOTIFICATION_REQUESTED_V1]: NotificationRequestedPayloadSchema,
  [RECEIVABLES_NOTIFICATION_REQUESTED_V1]: NotificationRequestedPayloadSchema,
  [IDENTITY_NOTIFICATION_REQUESTED_V1]: NotificationRequestedPayloadSchema,
} as const;

/** The whole outbox event; a staff audience is resolved in the envelope's property (OQ-332), so it needs one. */
export const NotificationRequestedEnvelopeSchema = EventEnvelopeSchema.extend({
  type: z.enum(NOTIFICATION_REQUESTED_TYPES),
  payload: NotificationRequestedPayloadSchema,
}).superRefine((e, ctx) => {
  if (e.payload.recipient.kind === 'staff' && e.propertyId === null)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['propertyId'], message: 'a staff audience needs a property' });
});

/**
 * I7 slice 3 (ADR-0018 "Dispatch", BR-COM-04): one queued external message, written by intake in the transaction that inserts it.
 * The dispatcher consumes it (and the sweep catches what it missed); ids, the channel and the hold instant only.
 */
export const MESSAGE_QUEUED_V1 = 'communications.message.queued.v1';
export const MessageQueuedPayloadSchema = z.object({
  messageId: UuidSchema,
  channel: z.enum(['email', 'whatsapp', 'sms', 'push']),
  notBefore: z.string().datetime().nullable(),
});
export type MessageQueuedPayload = z.infer<typeof MessageQueuedPayloadSchema>;

/**
 * I7 slice 8 fix (R54, COM-09; ADR-0018 Amendment G1): a queued message's hold was set again, moved or released (a re-hold at
 * dispatch, a window PUT, a release by the sweep, a property zone change), written in that transaction. The relay delays its
 * dispatch job until `notBefore` (the timed release); the sweep is the safety net. Additive: a new type. Ids, the channel and the
 * instant only.
 */
export const MESSAGE_RESCHEDULED_V1 = 'communications.message.rescheduled.v1';
export const MessageRescheduledPayloadSchema = z.object({
  messageId: UuidSchema,
  channel: z.enum(['email', 'whatsapp', 'sms', 'push']),
  notBefore: z.string().datetime(),
});
export type MessageRescheduledPayload = z.infer<typeof MessageRescheduledPayloadSchema>;

/**
 * I7 slice 4 (COM-07, ADR-0018 "Webhooks"): a verified provider callback was stored and matched to a message of this tenant; the
 * worker's consumer applies it forward-only. Ids only (additive; a breaking change is a new v2).
 */
export const PROVIDER_CALLBACK_RECEIVED_V1 = 'communications.provider-callback.received.v1';
export const ProviderCallbackReceivedPayloadSchema = z.object({
  callbackId: UuidSchema,
  messageId: UuidSchema,
});
export type ProviderCallbackReceivedPayload = z.infer<typeof ProviderCallbackReceivedPayloadSchema>;
