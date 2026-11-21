import type { Grant, TenantRole } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  canDeactivate,
  canEnterContext,
  canGrant,
  contextsFrom,
  isStaffRole,
  toGrant,
  validateRoleTarget,
  type RoleAssignment,
} from './grants';
import {
  acceptInvitation,
  effectiveStatus,
  INVITATION_INVALID,
  invitationMatches,
  InvitationStateMachine,
  newInvitation,
  revokeInvitation,
} from './invitation';

const T = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const T2 = '0193a1c2-7b4e-7c1d-9f00-0000000000b2';
const P1 = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const P2 = '0193a1c2-7b4e-7c1d-9f00-0000000000c2';
const P3 = '0193a1c2-7b4e-7c1d-9f00-0000000000c3';

const g = (role: TenantRole, propertyId: string | null = role === 'TENANT_ADMIN' ? null : P1, tenantId = T): Grant => ({
  role,
  tenantId,
  propertyId,
});
const asg = (role: TenantRole, propertyId: string | null, over: Partial<RoleAssignment> = {}): RoleAssignment => ({
  id: `a-${role}-${propertyId}`,
  tenantId: T,
  userId: 'u1',
  role,
  propertyId,
  status: 'active',
  grantedBy: null,
  ...over,
});

describe('IAM-05 validateRoleTarget', () => {
  it('IAM-05: tenant admin takes no properties; every other role needs at least one', () => {
    expect(validateRoleTarget('TENANT_ADMIN', [])).toEqual({ ok: true, value: 'TENANT_ADMIN' });
    expect(validateRoleTarget('FRONT_DESK', [P1, P2])).toEqual({ ok: true, value: 'FRONT_DESK' });
    const a = validateRoleTarget('TENANT_ADMIN', [P1]);
    expect(!a.ok && a.error.details).toEqual([
      { field: 'propertyIds', message: expect.stringContaining('TENANT_ADMIN') },
    ]);
    const b = validateRoleTarget('ACCOUNTANT', []);
    expect(!b.ok && b.error.details).toEqual([{ field: 'propertyIds', message: 'at least one property is required' }]);
  });

  it('IAM-05: unknown roles, PLATFORM_ADMIN and duplicate properties are rejected', () => {
    for (const bad of ['ROOT', 'PLATFORM_ADMIN', undefined, 5]) {
      const r = validateRoleTarget(bad, [P1]);
      expect(!r.ok && r.error.details).toEqual([{ field: 'role', message: 'is not a tenant role' }]);
    }
    const d = validateRoleTarget('AUDITOR', [P1, P1]);
    expect(!d.ok && d.error.details).toEqual([{ field: 'propertyIds', message: 'must not repeat' }]);
  });

  it('IAM-04: a consumer is invited to specific properties like staff', () => {
    expect(validateRoleTarget('CONSUMER', [P1]).ok).toBe(true);
    expect(validateRoleTarget('CONSUMER', []).ok).toBe(false);
    expect(isStaffRole('CONSUMER')).toBe(false);
    expect(isStaffRole('AUDITOR')).toBe(true);
  });
});

describe('IAM-05 canGrant (section 4: property manager creates staff below their level)', () => {
  it.each(['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const)(
    'IAM-05: a tenant admin may grant %s anywhere in the tenant',
    (role) => {
      expect(canGrant([g('TENANT_ADMIN')], T, role, role === 'TENANT_ADMIN' ? [] : [P1, P2, P3]).ok).toBe(true);
    },
  );

  it('IAM-05: a tenant admin of another tenant has no power here', () => {
    const r = canGrant([g('TENANT_ADMIN', null, T2)], T, 'FRONT_DESK', [P1]);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it.each(['ACCOUNTANT', 'FRONT_DESK', 'AUDITOR'] as const)(
    'IAM-05: a property manager may grant %s in own property',
    (role) => {
      expect(canGrant([g('PROPERTY_MANAGER', P1)], T, role, [P1]).ok).toBe(true);
    },
  );

  it('IAM-05: a property manager may grant consumers (rank 0) in own property', () => {
    expect(canGrant([g('PROPERTY_MANAGER', P1)], T, 'CONSUMER', [P1]).ok).toBe(true);
  });

  it.each(['TENANT_ADMIN', 'PROPERTY_MANAGER'] as const)(
    'IAM-05: a property manager may NOT grant %s (not below own level)',
    (role) => {
      const r = canGrant([g('PROPERTY_MANAGER', P1)], T, role, role === 'TENANT_ADMIN' ? [] : [P1]);
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
      expect(!r.ok && r.error.message).toContain('below your own level');
    },
  );

  it('IAM-05: a property manager may grant only in properties they manage (own properties only)', () => {
    const pm = [g('PROPERTY_MANAGER', P1)];
    const other = canGrant(pm, T, 'FRONT_DESK', [P2]);
    expect(!other.ok && other.error.message).toContain('properties you manage');
    const mixed = canGrant(pm, T, 'FRONT_DESK', [P1, P2]);
    expect(mixed.ok).toBe(false);
    expect(canGrant([g('PROPERTY_MANAGER', P1), g('PROPERTY_MANAGER', P2)], T, 'FRONT_DESK', [P1, P2]).ok).toBe(true);
  });

  it('IAM-05: being manager somewhere does not extend to properties where the actor holds a lower role', () => {
    const grants = [g('PROPERTY_MANAGER', P1), g('FRONT_DESK', P2)];
    expect(canGrant(grants, T, 'AUDITOR', [P2]).ok).toBe(false);
  });

  it.each(['ACCOUNTANT', 'AUDITOR', 'CONSUMER'] as const)('IAM-05: a %s cannot grant anything', (role) => {
    expect(!canGrant([g(role)], T, 'CONSUMER', [P1]).ok).toBe(true);
    expect(!canGrant([g(role)], T, 'FRONT_DESK', [P1]).ok).toBe(true);
  });

  it('IAM-04: a FRONT_DESK may invite CONSUMERs in its own property only, and no staff roles', () => {
    expect(canGrant([g('FRONT_DESK')], T, 'CONSUMER', [P1]).ok).toBe(true);
    const other = canGrant([g('FRONT_DESK')], T, 'CONSUMER', [P2]);
    expect(!other.ok && other.error.code).toBe('FORBIDDEN');
    const staff = canGrant([g('FRONT_DESK')], T, 'AUDITOR', [P1]);
    expect(!staff.ok && staff.error.code).toBe('FORBIDDEN');
  });
});

describe('IAM-09 canDeactivate and toGrant', () => {
  it('IAM-09: a tenant admin may deactivate anyone in the tenant', () => {
    expect(canDeactivate([g('TENANT_ADMIN')], T, [asg('PROPERTY_MANAGER', P1), asg('TENANT_ADMIN', null)]).ok).toBe(
      true,
    );
  });

  it('IAM-09: a property manager may deactivate front desk in own property but not another property manager', () => {
    const pm = [g('PROPERTY_MANAGER', P1)];
    expect(canDeactivate(pm, T, [asg('FRONT_DESK', P1)]).ok).toBe(true);
    const r = canDeactivate(pm, T, [asg('PROPERTY_MANAGER', P1)]);
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('IAM-09: one out-of-scope assignment blocks the whole deactivation; revoked assignments are ignored', () => {
    const pm = [g('PROPERTY_MANAGER', P1)];
    expect(canDeactivate(pm, T, [asg('FRONT_DESK', P1), asg('FRONT_DESK', P2)]).ok).toBe(false);
    expect(canDeactivate(pm, T, [asg('FRONT_DESK', P1), asg('PROPERTY_MANAGER', P2, { status: 'revoked' })]).ok).toBe(
      true,
    );
  });

  it('IAM-09: toGrant maps an assignment to an authorisation grant', () => {
    expect(toGrant(asg('FRONT_DESK', P1))).toEqual({ role: 'FRONT_DESK', tenantId: T, propertyId: P1 });
  });
});

describe('IAM-06 contextsFrom / canEnterContext', () => {
  const list = [
    asg('PROPERTY_MANAGER', P1),
    asg('FRONT_DESK', P2),
    asg('AUDITOR', P1, { tenantId: T2 }),
    asg('TENANT_ADMIN', null, { tenantId: '0193a1c2-7b4e-7c1d-9f00-0000000000f3' }),
    asg('CONSUMER', P3, { status: 'revoked' }),
  ];

  it('IAM-06: one context per tenant listing roles and properties; revoked grants are invisible', () => {
    const c = contextsFrom(list);
    expect(c).toHaveLength(3);
    expect(c[0]).toEqual({
      tenantId: T,
      tenantWide: false,
      propertyIds: [P1, P2],
      roles: ['PROPERTY_MANAGER', 'FRONT_DESK'],
    });
    expect(c[1]).toMatchObject({ tenantId: T2, propertyIds: [P1], roles: ['AUDITOR'] });
    expect(c[2]).toMatchObject({ tenantWide: true, propertyIds: [] });
    expect(contextsFrom([])).toEqual([]);
    expect(contextsFrom([asg('CONSUMER', P1, { status: 'revoked' })])).toEqual([]);
  });

  it('IAM-06: roles and properties are de-duplicated', () => {
    const c = contextsFrom([asg('FRONT_DESK', P1), asg('FRONT_DESK', P1, { id: 'dup' })]);
    expect(c[0]).toMatchObject({ propertyIds: [P1], roles: ['FRONT_DESK'] });
  });

  it('IAM-06: canEnterContext allows granted tenants/properties and refuses everything else', () => {
    const c = contextsFrom(list);
    expect(canEnterContext(c, T, null)).toBe(true);
    expect(canEnterContext(c, T, P1)).toBe(true);
    expect(canEnterContext(c, T, P3)).toBe(false);
    expect(canEnterContext(c, '0193a1c2-7b4e-7c1d-9f00-0000000000ff', null)).toBe(false);
    expect(canEnterContext(c, '0193a1c2-7b4e-7c1d-9f00-0000000000f3', P3)).toBe(true); // tenant-wide
  });
});

describe('IAM-03 invitations', () => {
  const NOW = new Date('2026-04-01T10:00:00Z');
  const target = { kind: 'email', value: 'new@example.test' } as const;
  const inv = (days = 7) => newInvitation('i1', T, target, 'FRONT_DESK', [P1], 'u-admin', NOW, days);
  const after = (ms: number) => new Date(NOW.getTime() + ms);
  const DAY = 24 * 3600_000;

  it('IAM-03: a new invitation is pending and expires after the tenant setting (default 7 days)', () => {
    const i = inv();
    expect(i).toMatchObject({
      status: 'pending',
      version: 1,
      acceptedBy: null,
      invitedBy: 'u-admin',
      propertyIds: [P1],
    });
    expect(i.expiresAt).toEqual(after(7 * DAY));
    expect(inv(3).expiresAt).toEqual(after(3 * DAY));
  });

  it('IAM-03: property ids are copied, not aliased', () => {
    const ids = [P1];
    const i = newInvitation('i', T, target, 'FRONT_DESK', ids, null, NOW, 7);
    ids.push(P2);
    expect(i.propertyIds).toEqual([P1]);
  });

  it('IAM-03: effective status turns expired exactly at expiresAt; non-pending states are unchanged', () => {
    const i = inv();
    expect(effectiveStatus(i, after(7 * DAY - 1))).toBe('pending');
    expect(effectiveStatus(i, after(7 * DAY))).toBe('expired');
    expect(effectiveStatus({ ...i, status: 'revoked' }, after(8 * DAY))).toBe('revoked');
    expect(effectiveStatus({ ...i, status: 'accepted' }, after(8 * DAY))).toBe('accepted');
  });

  it('IAM-03: accepting a pending invitation records the user and bumps the version', () => {
    const r = acceptInvitation(inv(), 'u-new', after(DAY));
    expect(r.ok && r.value).toMatchObject({ status: 'accepted', acceptedBy: 'u-new', version: 2 });
  });

  it('IAM-03: expired, revoked and already accepted invitations cannot be accepted', () => {
    const i = inv();
    const expired = acceptInvitation(i, 'u', after(8 * DAY));
    expect(!expired.ok && expired.error.code).toBe(INVITATION_INVALID);
    const accepted = acceptInvitation(i, 'u', after(DAY));
    expect(accepted.ok && acceptInvitation(accepted.value, 'u2', after(DAY)).ok).toBe(false);
    const revoked = revokeInvitation(i, after(DAY));
    expect(revoked.ok && acceptInvitation(revoked.value, 'u', after(DAY)).ok).toBe(false);
  });

  it('IAM-03: revoking a pending invitation works once; revoking an expired or accepted one is INVALID_STATE', () => {
    const i = inv();
    const r = revokeInvitation(i, after(DAY));
    expect(r.ok && r.value.status).toBe('revoked');
    expect(r.ok && revokeInvitation(r.value, after(DAY)).ok).toBe(false);
    const late = revokeInvitation(i, after(9 * DAY));
    expect(!late.ok && late.error.code).toBe('INVALID_STATE');
    const acc = acceptInvitation(i, 'u', after(DAY));
    expect(acc.ok && revokeInvitation(acc.value, after(DAY)).ok).toBe(false);
  });

  it('IAM-03: state machine only leaves pending', () => {
    for (const s of ['accepted', 'revoked', 'expired'] as const)
      for (const t of ['pending', 'accepted', 'revoked', 'expired'] as const)
        expect(InvitationStateMachine.canTransition(s, t), `${s}->${t}`).toBe(false);
    for (const t of ['accepted', 'revoked', 'expired'] as const)
      expect(InvitationStateMachine.canTransition('pending', t)).toBe(true);
  });

  it('IAM-03: the verified identifier must equal the invitation target (kind and value)', () => {
    const i = inv();
    expect(invitationMatches(i, { kind: 'email', value: 'new@example.test' })).toBe(true);
    expect(invitationMatches(i, { kind: 'email', value: 'other@example.test' })).toBe(false);
    expect(invitationMatches(i, { kind: 'mobile', value: 'new@example.test' })).toBe(false);
  });
});
