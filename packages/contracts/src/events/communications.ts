import { UuidSchema } from '../common';
import { z } from '../zod';
import { EventEnvelopeSchema } from './envelope';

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

const TemplateKeySchema = z
  .string()
  .max(100)
  .regex(/^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_-]*)+$/, 'must be a lower-case dotted template key');

/** BR-COM-02: the causing event id, or that id with a suffix where a notifier keys per channel (`<eventId>:email`). */
const SourceKeySchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9:._-]+$/, 'must be an id-like key');

/** `resource:action` as in the shared-kernel permissions (OQ-332). */
const PermissionSchema = z
  .string()
  .regex(/^[a-z][a-z_]*(\.[a-z][a-z_]*)*:(create|read|update|delete|approve|request)$/, 'must be a permission');

const recipientSchema = (strict: boolean) => {
  const shape = <T extends z.ZodRawShape>(s: T) => (strict ? z.object(s).strict() : z.object(s).strip());
  return z.discriminatedUnion('kind', [
    shape({ kind: z.literal('member'), memberId: UuidSchema }),
    shape({ kind: z.literal('user'), userId: UuidSchema }),
    shape({ kind: z.literal('staff'), permission: PermissionSchema }),
  ]);
};

/** A data key names a fact, never a person's detail, a document number or a secret. */
const FORBIDDEN_DATA_KEY = /name|mobile|phone|email|address|otp|token|secret|password|number/i;
const DataKeySchema = z
  .string()
  .regex(/^[a-z][A-Za-z0-9]{0,63}$/, 'must be a camelCase key')
  .refine((k) => !FORBIDDEN_DATA_KEY.test(k), 'must not name personal data, a document number or a secret');

/** Ids, codes, ISO dates and digit-string paise: no whitespace, no `@`, at most 200 characters. */
const DataValueSchema = z.union([
  z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9:._+-]*$/, 'must be an id, code, date or amount'),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

const DataSchema = z
  .record(DataKeySchema, DataValueSchema)
  .refine((d) => Object.keys(d).length <= 50, 'at most 50 template data fields');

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
