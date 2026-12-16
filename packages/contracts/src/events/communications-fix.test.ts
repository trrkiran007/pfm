import { describe, expect, it } from 'vitest';
import { NotificationRequestedPayloadSchema, parseNotificationRequestedLeniently } from './communications';

/**
 * I7 slice 5 fix pass (R32 m1 / OQ-392, R35 / OQ-393; additive): a staff recipient may add up to 4 further permissions (any of
 * them; each person once), up to 6 role codes (only grants of those roles) and up to 5 excluded user ids (the recorder).
 */
const ID = '0195f3a0-0000-7000-8000-000000000001';
const P = {
  templateKey: 'staff.payment.confirmation_needed',
  idempotencyKey: ID,
  recipient: { kind: 'staff', permission: 'payment:update' },
  channel: null,
  unitId: null,
  data: { paymentId: ID },
};
const ok = (recipient: unknown) => NotificationRequestedPayloadSchema.safeParse({ ...P, recipient }).success;

describe('OQ-392 / OQ-393 a staff recipient of several permissions, roles and excluded users', () => {
  it('OQ-392: alsoPermissions holds up to 4 permissions', () => {
    expect(
      ok({ kind: 'staff', permission: 'payment.reversal:approve', alsoPermissions: ['payment.reversal:update'] }),
    ).toBe(true);
    expect(ok({ kind: 'staff', permission: 'payment:update', alsoPermissions: Array(5).fill('payment:read') })).toBe(
      false,
    );
    expect(ok({ kind: 'staff', permission: 'payment:update', alsoPermissions: ['admin'] })).toBe(false);
  });

  it('OQ-393: roles are upper-case role codes (up to 6); exceptUserIds are UUIDs (up to 5)', () => {
    expect(
      ok({
        kind: 'staff',
        permission: 'payment:update',
        roles: ['PROPERTY_MANAGER', 'TENANT_ADMIN'],
        exceptUserIds: [ID],
      }),
    ).toBe(true);
    expect(ok({ kind: 'staff', permission: 'payment:update', roles: ['accountant'] })).toBe(false);
    expect(ok({ kind: 'staff', permission: 'payment:update', roles: Array(7).fill('ACCOUNTANT') })).toBe(false);
    expect(ok({ kind: 'staff', permission: 'payment:update', exceptUserIds: ['not-a-uuid'] })).toBe(false);
    expect(ok({ kind: 'staff', permission: 'payment:update', exceptUserIds: Array(6).fill(ID) })).toBe(false);
  });

  it('OQ-392: the lenient parse keeps the extras (the consumer reads them)', () => {
    const r = parseNotificationRequestedLeniently({
      ...P,
      recipient: { kind: 'staff', permission: 'payment:update', roles: ['ACCOUNTANT'], exceptUserIds: [ID] },
    });
    expect(r.success && r.data.recipient).toEqual({
      kind: 'staff',
      permission: 'payment:update',
      roles: ['ACCOUNTANT'],
      exceptUserIds: [ID],
    });
  });
});
