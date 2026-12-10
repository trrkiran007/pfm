import { describe, expect, it } from 'vitest';
import {
  BOOKINGS_NOTIFICATION_REQUESTED_V1,
  NotificationRequestedEnvelopeSchema,
  NotificationRequestedPayloadSchema,
  isNotificationRequestedType,
  parseNotificationRequestedLeniently,
} from './communications';

/** I7 slice 0 follow-up (ADR-0018, OQ-128, OQ-332, CLAUDE.md sections 9 and 10): negative cases the first suite leaves open. */
const ID = '0195f3a0-0000-7000-8000-000000000001';
const P = {
  templateKey: 'booking.confirmed',
  idempotencyKey: ID,
  recipient: { kind: 'member', memberId: ID },
  channel: null,
  unitId: null,
  data: { bookingId: ID },
};
const ENV = {
  id: ID,
  type: BOOKINGS_NOTIFICATION_REQUESTED_V1,
  occurredAt: '2026-12-10T10:00:00.000Z',
  tenantId: ID,
  propertyId: ID,
  aggregateId: ID,
  payload: P,
  traceparent: null,
};
const ok = (p: unknown) => NotificationRequestedPayloadSchema.safeParse(p).success;
const envOk = (e: unknown) => NotificationRequestedEnvelopeSchema.safeParse(e).success;

describe('ADR-0018 envelope negatives', () => {
  it('ADR-0018: an unknown version of a request type is not a request (v2 until it is published)', () => {
    expect(isNotificationRequestedType('bookings.notification.requested.v2')).toBe(false);
    expect(envOk({ ...ENV, type: 'bookings.notification.requested.v2' })).toBe(false);
    expect(envOk({ ...ENV, type: 'communications.notification.requested.v1' })).toBe(false);
  });

  it('ADR-0018: the envelope checks the payload strictly (no PII key, no unknown key)', () => {
    expect(envOk({ ...ENV, payload: { ...P, data: { memberName: 'Asha Rao' } } })).toBe(false);
    expect(envOk({ ...ENV, payload: { ...P, extra: 1 } })).toBe(false);
    expect(envOk({ ...ENV, payload: {} })).toBe(false);
  });

  it('NFR-08: a request without a tenant, or with a malformed property, is refused', () => {
    const { tenantId: _t, ...noTenant } = ENV;
    expect(envOk(noTenant)).toBe(false);
    expect(envOk({ ...ENV, tenantId: null })).toBe(false);
    expect(envOk({ ...ENV, propertyId: 'p-1' })).toBe(false);
  });
});

describe('ADR-0018 payload negatives', () => {
  it('OQ-128: every field is required of producers: channel and data may not be omitted', () => {
    const { channel: _c, ...noChannel } = P;
    const { data: _d, ...noData } = P;
    expect(ok(noChannel)).toBe(false);
    expect(ok(noData)).toBe(false);
  });

  it('PRP-07: unitId is a UUID or null', () => {
    expect(ok({ ...P, unitId: 'unit-12B' })).toBe(false);
  });

  it('OQ-332: a staff permission names a known action; a user id is a UUID', () => {
    for (const permission of ['booking:fly', 'booking:*', 'Booking:update', ':update'])
      expect(ok({ ...P, recipient: { kind: 'staff', permission } }), permission).toBe(false);
    expect(ok({ ...P, recipient: { kind: 'user', userId: 'u-1' } })).toBe(false);
  });

  it('ADR-0018: a template key is lower case in every segment', () => {
    expect(ok({ ...P, templateKey: 'booking.Confirmed' })).toBe(false);
  });

  it('CLAUDE.md section 10: a password-shaped value is refused under any key (OQ-341 allowlist: no key denylist)', () => {
    expect(ok({ ...P, data: { password: 'Pa55word!' } })).toBe(false);
    expect(ok({ ...P, data: { newPassword: 'hunter2X' } })).toBe(false);
  });

  it('OQ-128: the lenient parse still refuses an unknown recipient kind and a missing field', () => {
    expect(parseNotificationRequestedLeniently({ ...P, recipient: { kind: 'group', id: ID } }).success).toBe(false);
    expect(parseNotificationRequestedLeniently({ ...P, recipient: { kind: 'staff' } }).success).toBe(false);
    const { data: _d, ...noData } = P;
    expect(parseNotificationRequestedLeniently(noData).success).toBe(false);
  });
});

/**
 * The cases that were red against the first key denylist. Owner ruling OQ-341 (R2) replaces the denylist with an allowlist by key
 * suffix, under which every one of these values is refused by its shape.
 */
describe('CLAUDE.md section 10 / ADR-0008 / OQ-341 values the first denylist let through', () => {
  it('ADR-0008: document-number keys are refused (No, Num, Seq, Serial)', () => {
    for (const key of ['invoiceNo', 'receiptNo', 'docNo', 'invoiceNum', 'receiptSeq', 'serialNo'])
      expect(ok({ ...P, data: { [key]: 'INV-2026-27-0001' } }), key).toBe(false);
  });

  it('CLAUDE.md section 10: contact and identity-document keys are refused', () => {
    for (const key of ['contact', 'msisdn', 'whatsapp', 'pan', 'aadhaar', 'vehicleReg'])
      expect(ok({ ...P, data: { [key]: '+919800000000' } }), key).toBe(false);
  });

  it('OQ-331: secret-like keys are refused', () => {
    for (const key of ['pin', 'passcode', 'apiKey', 'credential', 'link', 'verificationUrl'])
      expect(ok({ ...P, data: { [key]: '123456' } }), key).toBe(false);
  });
});
