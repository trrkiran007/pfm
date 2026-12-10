import { describe, expect, it } from 'vitest';
import { Resources, roleHasPermission, TenantRoles, type Permission, type TenantRole } from '../index';

/**
 * I7 slice 1 fix pass, OQ-351 (owner ruling R9, 2026-12-10): notification templates are their own resource of the matrix. The
 * tenant admin and the property manager read and update them; the accountant, front desk and auditor read them; the consumer
 * has none. Templates no longer borrow the announcement permissions.
 */
const WANT: Readonly<Record<TenantRole, readonly ('read' | 'update')[]>> = {
  TENANT_ADMIN: ['read', 'update'],
  PROPERTY_MANAGER: ['read', 'update'],
  ACCOUNTANT: ['read'],
  FRONT_DESK: ['read'],
  AUDITOR: ['read'],
  CONSUMER: [],
};

describe('OQ-351 the notification_template resource', () => {
  it('OQ-351: it is appended to the resources, after booking.deposit_deduction', () => {
    expect(Resources.slice(-2)).toEqual(['booking.deposit_deduction', 'notification_template']);
  });

  it.each(TenantRoles.map((r) => [r]))('OQ-351: %s holds exactly its row, with no qualifier', (role) => {
    for (const action of ['create', 'read', 'update', 'delete', 'approve', 'request'] as const) {
      const g = roleHasPermission(role, `notification_template:${action}` as Permission);
      expect(Boolean(g), `${role} ${action}`).toBe(WANT[role].includes(action as 'read' | 'update'));
      if (g) expect(g.qualifier).toBeNull();
    }
  });
});
