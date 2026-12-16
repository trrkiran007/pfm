import { describe, expect, it } from 'vitest';
import type { IdentityTx, IdentityUnitOfWork } from './ports';
import { createStaffRecipientQueries } from './staff-recipients';

/**
 * I7 slice 3 (OQ-332, ADR-0018 "Intake"): the published read of the staff a notice audience reaches: the active staff of the
 * tenant holding the permission in the property (a tenant-wide grant covers every property). User ids only. Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-0000000000c9';
const P1 = '0195f3a0-0000-7000-8000-0000000000d1';
const P2 = '0195f3a0-0000-7000-8000-0000000000d2';
const ADMIN = '0195f3a0-0000-7000-8000-0000000000a1';
const PM1 = '0195f3a0-0000-7000-8000-0000000000a2';
const PM2 = '0195f3a0-0000-7000-8000-0000000000a3';
const FD1 = '0195f3a0-0000-7000-8000-0000000000a4';
const SUSPENDED = '0195f3a0-0000-7000-8000-0000000000a5';

const grant = (userId: string, role: string, propertyId: string | null) => ({
  id: `${userId}-${role}`,
  tenantId: TENANT,
  userId,
  role,
  propertyId,
  status: 'active',
  grantedBy: null,
});

function harness() {
  const scopes: unknown[] = [];
  const staff = [
    { userId: ADMIN, assignments: [grant(ADMIN, 'TENANT_ADMIN', null)] },
    { userId: PM1, assignments: [grant(PM1, 'PROPERTY_MANAGER', P1)] },
    { userId: PM2, assignments: [grant(PM2, 'PROPERTY_MANAGER', P2)] },
    { userId: FD1, assignments: [grant(FD1, 'FRONT_DESK', P1)] },
    { userId: SUSPENDED, assignments: [grant(SUSPENDED, 'PROPERTY_MANAGER', P1)] },
  ];
  const tx = {
    assignments: {
      listUsersInTenant: async (_f: unknown, page: { cursor?: string }) =>
        page.cursor ? { items: staff.slice(3), nextCursor: null } : { items: staff.slice(0, 3), nextCursor: 'next' },
    },
    users: {
      getMany: async (ids: readonly string[]) =>
        ids.map((id) => ({ id, status: id === SUSPENDED ? 'suspended' : 'active' })),
    },
  } as unknown as IdentityTx;
  const uow: IdentityUnitOfWork = {
    run: async (scope, fn) => {
      scopes.push(scope);
      return fn(tx);
    },
  };
  return { q: createStaffRecipientQueries(uow), scopes };
}

describe('OQ-332 staff audience (identity published query)', () => {
  it('OQ-332: holders of the permission in the property, the tenant-wide admin included; another property’s staff are not', async () => {
    const { q, scopes } = harness();
    expect([...(await q.withPermission(TENANT, P1, 'tenant.settings:update'))].sort()).toEqual([ADMIN]);
    expect([...(await q.withPermission(TENANT, P1, 'booking:update'))].sort()).toEqual([ADMIN, PM1, FD1].sort());
    expect(scopes.every((s) => JSON.stringify(s) === JSON.stringify({ tenantId: TENANT }))).toBe(true);
  });

  it('OQ-332: without a property only tenant-wide holders are reached; a suspended user never is; an unknown permission reaches nobody', async () => {
    const { q } = harness();
    expect(await q.withPermission(TENANT, null, 'booking:update')).toEqual([ADMIN]);
    expect(await q.withPermission(TENANT, P1, 'rocket:launch')).toEqual([]);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-332 a revoked grant reaches nobody (mutation review)', () => {
  it('OQ-332 / BR-ACC-01: a user whose only grant in the property is revoked is not in the audience (I12)', async () => {
    const REVOKED = '0195f3a0-0000-7000-8000-0000000000a6';
    const tx = {
      assignments: {
        listUsersInTenant: async () => ({
          items: [
            { userId: PM1, assignments: [grant(PM1, 'PROPERTY_MANAGER', P1)] },
            { userId: REVOKED, assignments: [{ ...grant(REVOKED, 'PROPERTY_MANAGER', P1), status: 'revoked' }] },
          ],
          nextCursor: null,
        }),
      },
      users: { getMany: async (ids: readonly string[]) => ids.map((id) => ({ id, status: 'active' })) },
    } as unknown as IdentityTx;
    const q = createStaffRecipientQueries({ run: async (_s, fn) => fn(tx) } as IdentityUnitOfWork);
    expect(await q.withPermission(TENANT, P1, 'booking:update')).toEqual([PM1]);
  });
});

describe('OQ-393 (R35) the staff audience restricted to roles', () => {
  it('OQ-393: with roles, only grants of those roles that carry the permission count', async () => {
    const { q } = harness();
    expect([...(await q.withPermission(TENANT, P1, 'booking:update', { roles: ['PROPERTY_MANAGER'] }))]).toEqual([PM1]);
    expect(
      [...(await q.withPermission(TENANT, P1, 'booking:update', { roles: ['TENANT_ADMIN', 'FRONT_DESK'] }))].sort(),
    ).toEqual([ADMIN, FD1].sort());
    expect([...(await q.withPermission(TENANT, P1, 'booking:update', { roles: ['ACCOUNTANT'] }))]).toEqual([]);
  });
});
