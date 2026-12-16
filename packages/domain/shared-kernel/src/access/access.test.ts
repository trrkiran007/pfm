import { describe, expect, it } from 'vitest';
import {
  authorize,
  authorizePlatform,
  canSeeProperty,
  coveringGrants,
  isRole,
  isTenantRole,
  isTenantWideRole,
  PlatformPermissions,
  permissionsOf,
  Resources,
  RoleRank,
  roleHasPermission,
  StaffRoles,
  TenantRoles,
  type Action,
  type Actor,
  type Grant,
  type Permission,
  type TenantRole,
} from '../index';

const T1 = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const T2 = '0193a1c2-7b4e-7c1d-9f00-0000000000b2';
const P1 = '0193a1c2-7b4e-7c1d-9f00-0000000000c1';
const P2 = '0193a1c2-7b4e-7c1d-9f00-0000000000c2';

const actorWith = (grants: Grant[], over: Partial<Actor> = {}): Actor => ({
  userId: '0193a1c2-7b4e-7c1d-9f00-0000000000d1',
  sessionId: '0193a1c2-7b4e-7c1d-9f00-0000000000e1',
  isPlatformAdmin: false,
  activeTenantId: T1,
  activePropertyId: null,
  grants,
  ...over,
});
const grant = (
  role: TenantRole,
  propertyId: string | null = role === 'TENANT_ADMIN' ? null : P1,
  tenantId = T1,
): Grant => ({
  role,
  tenantId,
  propertyId,
});

/**
 * BRD section 4 permission matrix (MVP), written independently of the implementation, in the BRD's
 * own notation: C/R/U/D letters, an optional qualifier, or the words approve / request.
 * Column order: TENANT_ADMIN, PROPERTY_MANAGER, ACCOUNTANT, FRONT_DESK, AUDITOR, CONSUMER.
 */
const BRD_MATRIX: Record<string, [string, string, string, string, string, string]> = {
  'tenant.settings': ['CRUD', 'R', 'R', '', '', ''],
  property: ['CRUD', 'RU', 'R', 'R', 'R', 'R own'],
  staff: ['CRUD', 'CRU below_own_level', 'R', '', 'R', ''],
  structure: ['CRUD', 'CRUD', 'R', 'R', 'R', 'R own'],
  member: ['CRUD', 'CRUD', 'RU', 'CRU', 'R', 'RU own_profile'],
  amenity: ['CRUD', 'CRUD', 'R', 'R', 'R', 'R'],
  booking: ['CRUD', 'CRUD', 'R', 'CRUD', 'R', 'CRD own'],
  fee_plan: ['CRUD', 'CRUD', 'CRUD', '', 'R', ''],
  invoice: ['CRUD', 'CRU', 'CRUD', 'R', 'R', 'R own'],
  payment: ['CRU', 'CRU', 'CRU', 'C cash_within_limit', 'R', 'C own'],
  'payment.reversal': ['CRU', 'approve', 'request', '', 'R', ''],
  receipt: ['R', 'R', 'R', 'R', 'R', 'R own'],
  announcement: ['CRUD', 'CRUD', 'CR', 'CR', 'R', 'R'],
  report: ['R', 'R', 'R', 'R bookings_only', 'R', ''],
  audit: ['R', 'R', 'R finance_events_only', '', 'R', ''],
  // OQ-73 (I4): collecting entity writes are tenant admin only (the use case checks the role); series and billing
  // settings are tenant admin and accountant; property manager and auditor read.
  billing_setup: ['CRUD', 'R', 'RU', '', 'R', ''],
  // I5 slice 1 (OQ-110, proposed): payment settings are changed by tenant admin and property manager; accountant reads.
  payment_settings: ['RU', 'RU', 'R', '', 'R', ''],
  // I5 slice 7 fix (PAY-10, OQ-168, owner ruling 2026-11-28): the daily collection summary is read by the roles that read
  // payments, and by front desk for its own collections only (the use case keeps its own collector bucket).
  collections: ['R', 'R', 'R', 'R own_collections', 'R', ''],
  // I5 slice 9 fix (RCT-07, owner ruling R3 2026-11-29): a duplicate copy of a receipt (re-print or re-send) is made by the staff
  // roles that act on receipts; the auditor keeps reading receipts and their copies (receipt:read) but makes none.
  'receipt.copy': ['C', 'C', 'C', 'C', '', ''],
  // I6 slice 8 fix (BKG-12, OQ-299, owner ruling R34 2026-12-04): only the tenant admin and the property manager deduct from or
  // forfeit a booking deposit; front desk (booking:update) releases in full only.
  'booking.deposit_deduction': ['U', 'U', '', '', '', ''],
  // I7 slice 1 fix (COM-05, OQ-351, owner ruling R9 2026-12-10): notification templates. Appended (additive).
  notification_template: ['RU', 'RU', 'R', 'R', 'R', ''],
  // I7 slice 3 fix (COM-07, OQ-368, owner ruling R24 2026-12-12): the delivery log. Appended (additive).
  notification_message: ['R', 'R', 'R', 'R', 'R', ''],
  // I7 slice 6 fix (COM-03, OQ-408, owner ruling R43 2026-12-14): the dues reminder schedule. Appended (additive).
  notification_rule: ['RU', 'RU', 'RU', '', '', ''],
};
const COLUMNS: TenantRole[] = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'];
const ACTIONS: Action[] = ['create', 'read', 'update', 'delete', 'approve', 'request'];
const LETTERS: Record<string, Action> = { C: 'create', R: 'read', U: 'update', D: 'delete' };

function expectedFor(cell: string): Map<Action, string | null> {
  const [letters = '', qualifier] = cell.trim().split(/\s+/);
  const out = new Map<Action, string | null>();
  if (!letters) return out;
  if (letters === 'approve' || letters === 'request') out.set(letters, qualifier ?? null);
  else for (const ch of letters) out.set(LETTERS[ch] as Action, qualifier ?? null);
  return out;
}

describe('IAM-05 / BRD section 4 permission matrix', () => {
  it('IAM-05: the test matrix covers every resource the code knows, and nothing else', () => {
    expect(Object.keys(BRD_MATRIX).sort()).toEqual([...Resources].sort());
  });

  const rows = Object.entries(BRD_MATRIX).flatMap(([resource, cells]) =>
    COLUMNS.map((role, i) => ({ resource, role, cell: cells[i] as string })),
  );

  it.each(rows)('IAM-05: $role on $resource = "$cell" (every action checked)', ({ resource, role, cell }) => {
    const expected = expectedFor(cell);
    for (const action of ACTIONS) {
      const got = roleHasPermission(role, `${resource}:${action}` as Permission);
      if (expected.has(action)) {
        expect(got, `${role} should have ${resource}:${action}`).toBeDefined();
        expect(got?.qualifier).toBe(expected.get(action));
      } else {
        expect(got, `${role} must NOT have ${resource}:${action}`).toBeUndefined();
      }
    }
  });

  it('IAM-05: permissionsOf lists exactly the BRD grants per role (no extras)', () => {
    for (const [i, role] of COLUMNS.entries()) {
      const want = Object.entries(BRD_MATRIX).flatMap(([resource, cells]) =>
        [...expectedFor(cells[i] as string)].map(([a, q]) => `${resource}:${a}|${q ?? ''}`),
      );
      const got = permissionsOf(role).map((g) => `${g.permission}|${g.qualifier ?? ''}`);
      expect(got.sort()).toEqual(want.sort());
    }
  });

  it('IAM-05: PLATFORM_ADMIN carries no tenant permissions (tenant data only via support session, ADM-06)', () => {
    expect(permissionsOf('PLATFORM_ADMIN' as TenantRole)).toEqual([]);
  });

  it('IAM-05: financial records are never hard-deleted: no role may delete invoices without being tenant admin or accountant (cancel with reason)', () => {
    const deleters = COLUMNS.filter((r) => roleHasPermission(r, 'invoice:delete'));
    expect(deleters).toEqual(['TENANT_ADMIN', 'ACCOUNTANT']);
    for (const r of COLUMNS) expect(roleHasPermission(r, 'receipt:delete')).toBeUndefined();
  });

  it('OQ-168: the unrestricted readers of the collection summary are exactly the payment readers; front desk is self-scoped', () => {
    const readers = (p: Permission) => COLUMNS.filter((r) => roleHasPermission(r, p)?.qualifier === null);
    expect(readers('collections:read')).toEqual(readers('payment:read'));
    expect(roleHasPermission('FRONT_DESK', 'collections:read')?.qualifier).toBe('own_collections');
    expect(roleHasPermission('FRONT_DESK', 'payment:read')).toBeUndefined();
    expect(roleHasPermission('CONSUMER', 'collections:read')).toBeUndefined();
  });

  it('IAM-05: the auditor is read-only everywhere', () => {
    for (const g of permissionsOf('AUDITOR')) expect(g.permission.endsWith(':read'), g.permission).toBe(true);
  });
});

describe('IAM-05 roles', () => {
  it('IAM-05: role guards and ranks', () => {
    expect(isRole('PLATFORM_ADMIN')).toBe(true);
    expect(isRole('ROOT')).toBe(false);
    expect(isRole(42)).toBe(false);
    expect(isTenantRole('PLATFORM_ADMIN')).toBe(false);
    expect(isTenantRole('FRONT_DESK')).toBe(true);
    expect(TenantRoles).not.toContain('PLATFORM_ADMIN');
    expect(StaffRoles).not.toContain('CONSUMER');
    expect(isTenantWideRole('TENANT_ADMIN')).toBe(true);
    expect(isTenantWideRole('PROPERTY_MANAGER')).toBe(false);
    expect(RoleRank.TENANT_ADMIN).toBeGreaterThan(RoleRank.PROPERTY_MANAGER);
    expect(RoleRank.PROPERTY_MANAGER).toBeGreaterThan(RoleRank.ACCOUNTANT);
    expect(RoleRank.ACCOUNTANT).toBeGreaterThan(RoleRank.FRONT_DESK);
    expect(RoleRank.CONSUMER).toBe(0);
  });
});

describe('BR-ACC-01 authorize()', () => {
  it('BR-ACC-01: target in another tenant is NOT_FOUND (never FORBIDDEN), even for a tenant admin', () => {
    const a = actorWith([grant('TENANT_ADMIN')]);
    const r = authorize(a, 'property:read', { tenantId: T2, propertyId: P1 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
  });

  it('BR-ACC-01: no active tenant selected is NOT_FOUND', () => {
    const a = actorWith([grant('TENANT_ADMIN')], { activeTenantId: null });
    const r = authorize(a, 'property:read', { tenantId: T1 });
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });

  it('BR-ACC-01: a grant for another tenant does not cover this tenant', () => {
    const a = actorWith([grant('TENANT_ADMIN', null, T2)]);
    const r = authorize(a, 'property:read', { tenantId: T1 });
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });

  it('BR-ACC-01: property outside every grant is NOT_FOUND', () => {
    const a = actorWith([grant('PROPERTY_MANAGER', P1)]);
    const r = authorize(a, 'property:update', { tenantId: T1, propertyId: P2 });
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });

  it('BR-ACC-01: in scope without the permission is FORBIDDEN and names the permission', () => {
    const a = actorWith([grant('FRONT_DESK', P1)]);
    const r = authorize(a, 'property:update', { tenantId: T1, propertyId: P1 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('FORBIDDEN');
      expect(r.error.details).toEqual([{ permission: 'property:update' }]);
    }
  });

  it('BR-ACC-01: order is tenant, then property, then permission (wrong property beats missing permission)', () => {
    const a = actorWith([grant('AUDITOR', P1)]);
    const r = authorize(a, 'property:delete', { tenantId: T1, propertyId: P2 });
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });

  it('BR-ACC-01: tenant admin (tenant-wide grant) covers every property of its tenant', () => {
    const a = actorWith([grant('TENANT_ADMIN')]);
    for (const p of [P1, P2, null]) {
      const r = authorize(a, 'property:create', { tenantId: T1, propertyId: p });
      expect(r.ok, String(p)).toBe(true);
    }
  });

  it('BR-ACC-01: a per-property role also covers tenant-level targets (no property), e.g. reading tenant settings', () => {
    const a = actorWith([grant('PROPERTY_MANAGER', P1)]);
    expect(authorize(a, 'tenant.settings:read', { tenantId: T1 }).ok).toBe(true);
    const w = authorize(a, 'tenant.settings:update', { tenantId: T1 });
    expect(!w.ok && w.error.code).toBe('FORBIDDEN');
  });

  it('BR-ACC-01: unrestricted grant yields an empty qualifier set', () => {
    const r = authorize(actorWith([grant('ACCOUNTANT', P1)]), 'invoice:create', { tenantId: T1, propertyId: P1 });
    expect(r.ok && r.value).toEqual({ role: 'ACCOUNTANT', qualifiers: new Set(), unrestricted: true });
  });

  it('BR-ACC-01: a qualified grant reports its qualifier', () => {
    const r = authorize(actorWith([grant('PROPERTY_MANAGER', P1)]), 'staff:create', { tenantId: T1, propertyId: P1 });
    expect(r.ok && r.value.qualifiers).toEqual(new Set(['below_own_level']));
    expect(r.ok && r.value.unrestricted).toBe(false);
  });

  it('BR-ACC-01: when several grants match, the least restricted wins (no qualifier beats any qualifier)', () => {
    const a = actorWith([grant('FRONT_DESK', P1), grant('ACCOUNTANT', P1)]);
    const r = authorize(a, 'payment:create', { tenantId: T1, propertyId: P1 });
    expect(r.ok && r.value.unrestricted).toBe(true);
    expect(r.ok && r.value.role).toBe('ACCOUNTANT');
    expect(r.ok && r.value.qualifiers.size).toBe(0);
  });

  it('BR-ACC-01: tenant admin plus property manager on staff:create resolves to unrestricted', () => {
    const a = actorWith([grant('PROPERTY_MANAGER', P1), grant('TENANT_ADMIN')]);
    const r = authorize(a, 'staff:create', { tenantId: T1, propertyId: P1 });
    expect(r.ok && r.value.unrestricted).toBe(true);
  });

  it('BR-ACC-01: several qualified grants merge their qualifiers', () => {
    const a = actorWith([grant('FRONT_DESK', P1), grant('CONSUMER', P1)]);
    const r = authorize(a, 'payment:create', { tenantId: T1, propertyId: P1 });
    expect(r.ok && r.value.unrestricted).toBe(false);
    expect(r.ok && r.value.qualifiers).toEqual(new Set(['cash_within_limit', 'own']));
  });

  it('BR-ACC-01: only grants covering the property count (a grant in P2 does not lend permissions in P1)', () => {
    const a = actorWith([grant('FRONT_DESK', P1), grant('ACCOUNTANT', P2)]);
    const r = authorize(a, 'invoice:create', { tenantId: T1, propertyId: P1 });
    expect(!r.ok && r.error.code).toBe('FORBIDDEN');
  });

  it('BR-ACC-01: coveringGrants and canSeeProperty agree', () => {
    const a = actorWith([grant('FRONT_DESK', P1), grant('TENANT_ADMIN', null, T2)]);
    expect(coveringGrants(a, { tenantId: T1, propertyId: P1 })).toHaveLength(1);
    expect(coveringGrants(a, { tenantId: T1, propertyId: P2 })).toHaveLength(0);
    expect(coveringGrants(a, { tenantId: T1 })).toHaveLength(1);
    expect(canSeeProperty(a, T1, P1)).toBe(true);
    expect(canSeeProperty(a, T1, P2)).toBe(false);
    expect(canSeeProperty(a, T2, P1)).toBe(false);
  });

  it.each(COLUMNS)('BR-ACC-01: %s in P1 gets NOT_FOUND on P2 and on tenant T2 for every resource read', (role) => {
    const a = actorWith([grant(role)]);
    for (const resource of Resources) {
      if (role === 'TENANT_ADMIN') continue; // tenant-wide: P2 is in scope
      expect(authorize(a, `${resource}:read` as Permission, { tenantId: T1, propertyId: P2 }).ok).toBe(false);
      const other = authorize(a, `${resource}:read` as Permission, { tenantId: T2, propertyId: P1 });
      expect(!other.ok && other.error.code).toBe('NOT_FOUND');
    }
  });
});

describe('ADM-05 authorizePlatform()', () => {
  it.each(PlatformPermissions)('ADM-05: platform admin may %s', (p) => {
    expect(authorizePlatform(actorWith([], { isPlatformAdmin: true, activeTenantId: null }), p).ok).toBe(true);
  });

  it.each(PlatformPermissions)('ADM-05: everyone else gets NOT_FOUND for %s (console is not discoverable)', (p) => {
    const r = authorizePlatform(actorWith([grant('TENANT_ADMIN')]), p);
    expect(!r.ok && r.error.code).toBe('NOT_FOUND');
  });
});
