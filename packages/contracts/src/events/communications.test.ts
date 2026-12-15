import { describe, expect, it } from 'vitest';
import {
  BOOKINGS_NOTIFICATION_REQUESTED_V1,
  IDENTITY_NOTIFICATION_REQUESTED_V1,
  NOTIFICATION_REQUESTED_EVENT_SCHEMAS,
  NotificationRequestedEnvelopeSchema,
  NotificationRequestedPayloadSchema,
  RECEIVABLES_NOTIFICATION_REQUESTED_V1,
  isNotificationRequestedType,
  parseNotificationRequestedLeniently,
} from './communications';
import { EVENT_TYPE_RE } from './envelope';

/**
 * I7 slice 0 (ADR-0018, ADR-0006, OQ-128, OQ-332, BR-COM-02, CLAUDE.md sections 9 and 10): the notification request a
 * producing context writes to its own outbox. One shared payload schema for every producer. Ids, template key, codes, dates
 * and digit-string paise only: never a name, a contact point, a document number, a secret or free text. Producers parse
 * strictly; the communications intake consumer parses leniently.
 */
const ID = '0195f3a0-0000-7000-8000-000000000001';
const MEMBER = '0195f3a0-0000-7000-8000-000000000002';
const UNIT = '0195f3a0-0000-7000-8000-000000000003';
const TENANT = '0195f3a0-0000-7000-8000-0000000000a1';
const PROPERTY = '0195f3a0-0000-7000-8000-0000000000c1';

/** The invoice-issued notice the I4 receivables notifier sends today, as a request. */
const INVOICE_ISSUED = {
  templateKey: 'receivables.invoice.issued',
  idempotencyKey: ID,
  recipient: { kind: 'member', memberId: MEMBER },
  channel: null,
  unitId: UNIT,
  data: { invoiceId: ID, dueDate: '2026-12-15', totalMinor: '1250000' },
};

const envelope = (over: Record<string, unknown> = {}, payload: Record<string, unknown> = INVOICE_ISSUED) => ({
  id: ID,
  type: RECEIVABLES_NOTIFICATION_REQUESTED_V1,
  occurredAt: '2026-12-10T10:00:00.000Z',
  tenantId: TENANT,
  propertyId: PROPERTY,
  aggregateId: ID,
  payload,
  traceparent: null,
  ...over,
});

const ok = (p: unknown) => NotificationRequestedPayloadSchema.safeParse(p).success;

describe('ADR-0018 notification request event types', () => {
  it('ADR-0018: bookings, receivables and identity each have a request type; each is a valid event type', () => {
    expect(BOOKINGS_NOTIFICATION_REQUESTED_V1).toBe('bookings.notification.requested.v1');
    expect(RECEIVABLES_NOTIFICATION_REQUESTED_V1).toBe('receivables.notification.requested.v1');
    expect(IDENTITY_NOTIFICATION_REQUESTED_V1).toBe('identity.notification.requested.v1');
    expect(Object.keys(NOTIFICATION_REQUESTED_EVENT_SCHEMAS).sort()).toEqual(
      [
        BOOKINGS_NOTIFICATION_REQUESTED_V1,
        IDENTITY_NOTIFICATION_REQUESTED_V1,
        RECEIVABLES_NOTIFICATION_REQUESTED_V1,
      ].sort(),
    );
    for (const [type, schema] of Object.entries(NOTIFICATION_REQUESTED_EVENT_SCHEMAS)) {
      expect(EVENT_TYPE_RE.test(type), type).toBe(true);
      expect(schema).toBe(NotificationRequestedPayloadSchema);
    }
  });

  it('ADR-0018: isNotificationRequestedType recognises the request types only', () => {
    expect(isNotificationRequestedType(BOOKINGS_NOTIFICATION_REQUESTED_V1)).toBe(true);
    expect(isNotificationRequestedType('residency.notification.requested.v1')).toBe(false);
    expect(isNotificationRequestedType('bookings.booking.confirmed.v1')).toBe(false);
  });
});

describe('ADR-0018 / OQ-332 the request payload (producers strict)', () => {
  it('ADR-0018: the notices the I3 to I6 notifiers send today parse as requests', () => {
    expect(ok(INVOICE_ISSUED)).toBe(true);
    expect(
      ok({
        templateKey: 'receivables.receipt.issued',
        idempotencyKey: `${ID}:email`,
        recipient: { kind: 'member', memberId: MEMBER },
        channel: 'email',
        unitId: null,
        data: { receiptId: ID, state: 'issued', receiptVersion: 2 },
      }),
    ).toBe(true);
    expect(
      ok({
        templateKey: 'booking.reminder',
        idempotencyKey: ID,
        recipient: { kind: 'member', memberId: MEMBER },
        channel: null,
        unitId: null,
        data: { bookingId: ID, startsAt: '2026-11-23T10:00:00Z', headCount: 4, refundMinor: null },
      }),
    ).toBe(true);
  });

  it('OQ-332: a user, a member or a staff audience named by a permission; WhatsApp is a channel hint', () => {
    expect(ok({ ...INVOICE_ISSUED, recipient: { kind: 'user', userId: MEMBER } })).toBe(true);
    expect(ok({ ...INVOICE_ISSUED, recipient: { kind: 'staff', permission: 'booking:update' } })).toBe(true);
    expect(ok({ ...INVOICE_ISSUED, recipient: { kind: 'staff', permission: 'payment.reversal:approve' } })).toBe(true);
    expect(ok({ ...INVOICE_ISSUED, channel: 'whatsapp' })).toBe(true);
    for (const recipient of [
      { kind: 'staff', permission: 'admin' },
      { kind: 'member', memberId: 'm-1' },
      { kind: 'member', memberId: MEMBER, mobile: '+910000000000' },
      { kind: 'group', id: MEMBER },
      { memberId: MEMBER },
    ])
      expect(ok({ ...INVOICE_ISSUED, recipient }), JSON.stringify(recipient)).toBe(false);
    expect(ok({ ...INVOICE_ISSUED, channel: 'telegram' })).toBe(false);
  });

  it('BR-COM-02: the source key is required, at most 200 characters of id characters', () => {
    expect(ok({ ...INVOICE_ISSUED, idempotencyKey: `${ID}:in_app` })).toBe(true);
    for (const idempotencyKey of ['', 'a b', 'x'.repeat(201), undefined])
      expect(ok({ ...INVOICE_ISSUED, idempotencyKey }), String(idempotencyKey)).toBe(false);
  });

  it('ADR-0018: the template key is a lower-case dotted key of at most 100 characters', () => {
    expect(ok({ ...INVOICE_ISSUED, templateKey: 'booking.rejected.not_decided_before_start' })).toBe(true);
    for (const templateKey of ['booking', 'Booking.confirmed', 'booking confirmed', `a.${'b'.repeat(99)}`])
      expect(ok({ ...INVOICE_ISSUED, templateKey }), templateKey).toBe(false);
  });

  it('CLAUDE.md section 10: template data never carries a name, contact point, document number, secret or free text', () => {
    for (const [key, value] of [
      ['memberName', 'Asha Rao'],
      ['mobile', '+919800000000'],
      ['phoneNo', '9800000000'],
      ['email', 'someone@example.invalid'],
      ['address', 'Flat 12 B'],
      ['otp', '123456'],
      ['token', 'Ab3xYz'],
      ['secret', 'S3cret'],
      ['invoiceNumber', 'INV-2026-27-0001'],
    ])
      expect(ok({ ...INVOICE_ISSUED, data: { [key as string]: value } }), key).toBe(false);
    for (const value of ['someone@example.invalid', 'Flat 12 B', 'a\nb', 'x'.repeat(201)])
      expect(ok({ ...INVOICE_ISSUED, data: { code: value } }), value).toBe(false);
    expect(ok({ ...INVOICE_ISSUED, data: { amount: Number.POSITIVE_INFINITY } })).toBe(false);
    expect(ok({ ...INVOICE_ISSUED, data: { nested: { a: 1 } } })).toBe(false);
    expect(ok({ ...INVOICE_ISSUED, data: { 'Bad-Key': 'x' } })).toBe(false);
    // At most 50 fields: each field below is valid on its own, so only the cap refuses the 51st.
    const fields = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'code']));
    expect(ok({ ...INVOICE_ISSUED, data: fields(50) })).toBe(true);
    expect(ok({ ...INVOICE_ISSUED, data: fields(51) })).toBe(false);
  });

  it('OQ-128: producers are strict: an unknown key or a missing field is refused', () => {
    expect(ok({ ...INVOICE_ISSUED, memberName: 'x' })).toBe(false);
    const { unitId: _unitId, ...withoutUnit } = INVOICE_ISSUED;
    expect(ok(withoutUnit)).toBe(false);
  });
});

describe('ADR-0018 / OQ-332 the request envelope', () => {
  it('ADR-0018: a request envelope of a known type parses', () => {
    expect(NotificationRequestedEnvelopeSchema.safeParse(envelope()).success).toBe(true);
  });

  it('OQ-332: a staff audience needs the property it is resolved in', () => {
    const staff = { ...INVOICE_ISSUED, recipient: { kind: 'staff', permission: 'booking:update' } };
    expect(NotificationRequestedEnvelopeSchema.safeParse(envelope({}, staff)).success).toBe(true);
    expect(NotificationRequestedEnvelopeSchema.safeParse(envelope({ propertyId: null }, staff)).success).toBe(false);
    expect(NotificationRequestedEnvelopeSchema.safeParse(envelope({ propertyId: null })).success).toBe(true);
  });

  it('ADR-0018: another event type is not a request envelope', () => {
    expect(
      NotificationRequestedEnvelopeSchema.safeParse(envelope({ type: 'bookings.booking.confirmed.v1' })).success,
    ).toBe(false);
  });
});

describe('OQ-128 the intake consumer parses leniently', () => {
  it('OQ-128: unknown keys added later are ignored at any depth; known fields are still checked', () => {
    const later = {
      ...INVOICE_ISSUED,
      priority: 'high',
      recipient: { kind: 'member', memberId: MEMBER, locale: 'en' },
    };
    const parsed = parseNotificationRequestedLeniently(later);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual(INVOICE_ISSUED);
    expect(
      parseNotificationRequestedLeniently({ ...later, recipient: { kind: 'member', memberId: 'x' } }).success,
    ).toBe(false);
    expect(parseNotificationRequestedLeniently({ ...later, data: { memberName: 'Asha Rao' } }).success).toBe(false);
  });
});

describe('R54 / R57 (I7 slice 8 fix pass) the timed dispatch of a held message and the property change it follows', () => {
  it('R54: communications.message.rescheduled.v1 carries the message id, its external channel and the instant it is due (ids, a code, an instant)', async () => {
    const { MESSAGE_RESCHEDULED_V1, MessageRescheduledPayloadSchema } = await import('./communications');
    expect(MESSAGE_RESCHEDULED_V1).toBe('communications.message.rescheduled.v1');
    expect(EVENT_TYPE_RE.test(MESSAGE_RESCHEDULED_V1)).toBe(true);
    const ok = { messageId: ID, channel: 'email', notBefore: '2026-12-15T01:30:00.000Z' };
    expect(MessageRescheduledPayloadSchema.parse(ok)).toEqual(ok);
    for (const bad of [
      { ...ok, notBefore: null },
      { ...ok, channel: 'in_app' },
      { ...ok, messageId: 'SY/2026-27/000001' },
      { messageId: ID, channel: 'email' },
    ])
      expect(MessageRescheduledPayloadSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('R57: tenancy.property.updated.v1 (the version and status Tenancy writes today) is parsed leniently by its consumers', async () => {
    const { TENANCY_PROPERTY_UPDATED_V1, PropertyUpdatedPayloadSchema } = await import('./tenancy');
    expect(TENANCY_PROPERTY_UPDATED_V1).toBe('tenancy.property.updated.v1');
    expect(PropertyUpdatedPayloadSchema.safeParse({ version: 3, status: 'active' }).success).toBe(true);
    expect(PropertyUpdatedPayloadSchema.safeParse({ version: 3, status: 'active', later: 'x' }).success).toBe(true);
    expect(PropertyUpdatedPayloadSchema.safeParse({ version: 'three', status: 'active' }).success).toBe(false);
  });
});
