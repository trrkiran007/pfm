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
    // A15 (R24 / OQ-368): notification_message is appended after it, so the pin checks the order, not the end of the list.
    const at = Resources.indexOf('notification_template');
    expect(Resources[at - 1]).toBe('booking.deposit_deduction');
    expect(at).toBeGreaterThan(0);
  });

  it.each(TenantRoles.map((r) => [r]))('OQ-351: %s holds exactly its row, with no qualifier', (role) => {
    for (const action of ['create', 'read', 'update', 'delete', 'approve', 'request'] as const) {
      const g = roleHasPermission(role, `notification_template:${action}` as Permission);
      expect(Boolean(g), `${role} ${action}`).toBe(WANT[role].includes(action as 'read' | 'update'));
      if (g) expect(g.qualifier).toBeNull();
    }
  });
});

/**
 * I7 slice 3 fix pass, OQ-368 (owner ruling R24, 2026-12-12): the delivery log has its own resource. Every staff role reads it
 * (tenant admin, property manager, accountant, front desk, auditor); the consumer has none; nobody writes it (the log is written by
 * the system only).
 */
describe('OQ-368 the notification_message resource', () => {
  it('OQ-368 / R1 / OQ-340: it is appended at the end of the resources (additive), after notification_template', () => {
    // A15 (R43 / OQ-408, under R1 / OQ-340): notification_rule is appended after it, so the pin checks the order, not the end.
    const at = Resources.indexOf('notification_message');
    expect(Resources[at - 1]).toBe('notification_template');
    expect(at).toBeGreaterThan(0);
  });

  it.each(TenantRoles.map((r) => [r]))(
    'OQ-368: %s reads the delivery log exactly as its row says, with no qualifier',
    (role) => {
      for (const action of ['create', 'read', 'update', 'delete', 'approve', 'request'] as const) {
        const g = roleHasPermission(role, `notification_message:${action}` as Permission);
        expect(Boolean(g), `${role} ${action}`).toBe(action === 'read' && role !== 'CONSUMER');
        if (g) expect(g.qualifier).toBeNull();
      }
    },
  );
});

/**
 * I7 slice 6 fix pass, OQ-408 (owner ruling R43, 2026-12-14): the dues reminder schedule has its own resource, no longer borrowing
 * invoice:update. It is granted to exactly the roles that held invoice:update unrestricted: the tenant admin, the property manager
 * and the accountant read and update it; the front desk, the auditor and the consumer have none.
 */
describe('OQ-408 the notification_rule resource', () => {
  it('OQ-408 / R1 / OQ-340: it is appended at the end of the resources (additive), after notification_message', () => {
    expect(Resources.slice(-2)).toEqual(['notification_message', 'notification_rule']);
  });

  it.each(TenantRoles.map((r) => [r]))('OQ-408: %s holds exactly its row, with no qualifier', (role) => {
    const want = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT'].includes(role) ? ['read', 'update'] : [];
    for (const action of ['create', 'read', 'update', 'delete', 'approve', 'request'] as const) {
      const g = roleHasPermission(role, `notification_rule:${action}` as Permission);
      expect(Boolean(g), `${role} ${action}`).toBe(want.includes(action));
      if (g) expect(g.qualifier).toBeNull();
    }
  });

  it('OQ-408: exactly the roles holding invoice:update unrestricted hold notification_rule:update', () => {
    for (const role of TenantRoles) {
      const invoice = roleHasPermission(role, 'invoice:update');
      const rule = roleHasPermission(role, 'notification_rule:update' as Permission);
      expect(Boolean(rule), role).toBe(Boolean(invoice) && invoice!.qualifier === null);
    }
  });
});
