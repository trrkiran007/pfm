import { NOTIFICATION_PERMISSION_RE, NOTIFICATION_TEMPLATE_KEY_RE } from '@propsquare/contracts';
import { PERMISSION_RE, TEMPLATE_KEY_RE } from '@propsquare/domain-communications';
import { describe, expect, it } from 'vitest';

/**
 * I7 slice 0 fix pass (architect m11): the contract (transport) and the domain (intake) check the same shapes. The domain may
 * not import the contracts and the contracts may not import the domain, so the parity is proven here, where both are visible.
 */
const TEMPLATE_KEYS = [
  'booking.confirmed',
  'booking.rejected.not_decided_before_start',
  'receivables.payment.paid-meanwhile',
  'staff.invoice_run.awaiting_approval',
  'booking',
  'Booking.confirmed',
  'booking.Confirmed',
  'booking..x',
  'booking.',
  '.booking',
  'booking confirmed',
  'booking.-x',
  'booking._x',
  'a.1',
  '',
];
const PERMISSIONS = [
  'booking:update',
  'payment.reversal:approve',
  'booking.deposit_deduction:update',
  'tenant.settings:read',
  'booking:fly',
  'booking:*',
  'Booking:update',
  ':update',
  'booking',
  'booking..x:read',
  'booking.:read',
  '_booking:read',
  'booking:Update',
  '',
];

describe('m11 domain and contract shapes agree', () => {
  it.each(TEMPLATE_KEYS.map((k) => [k]))('ADR-0018: template key %j', (key) => {
    expect(NOTIFICATION_TEMPLATE_KEY_RE.test(key)).toBe(TEMPLATE_KEY_RE.test(key));
  });

  it.each(PERMISSIONS.map((p) => [p]))('OQ-332: permission %j', (permission) => {
    expect(NOTIFICATION_PERMISSION_RE.test(permission)).toBe(PERMISSION_RE.test(permission));
  });

  it('m11: the two definitions are the same expression', () => {
    expect(NOTIFICATION_TEMPLATE_KEY_RE.source).toBe(TEMPLATE_KEY_RE.source);
    expect(NOTIFICATION_PERMISSION_RE.source).toBe(PERMISSION_RE.source);
  });
});
