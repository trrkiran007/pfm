import type { Member } from '@propsquare/domain-residency';
import { FixedClock } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import type { ResidencyUnitOfWork } from './ports';
import { createResidencyQueries } from './queries';

/**
 * I7 slice 4 (R27 / OQ-374, CLAUDE.md section 4 batch loading): the published memberIdsForUsers answers the member of each user in
 * one property in one read, with the same choice as memberIdForUser (not archived; an active member first, then the oldest).
 */
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const OTHER_PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000a2';
const TENANT = '0193a1c2-7b4e-7c1d-9f00-00000000000a';
const U1 = '0193a1c2-7b4e-7c1d-9f00-0000000000b1';
const U2 = '0193a1c2-7b4e-7c1d-9f00-0000000000b2';
const U3 = '0193a1c2-7b4e-7c1d-9f00-0000000000b3';

const member = (id: string, userId: string, status: Member['status'], propertyId = PROPERTY): Member => ({
  id,
  tenantId: TENANT,
  propertyId,
  name: `Member ${id}`,
  mobile: null,
  email: null,
  preferredLanguage: 'en',
  notificationPrefs: {} as Member['notificationPrefs'],
  memberNo: null,
  status,
  userId,
  version: 1,
});

function queries(rows: Member[], reads: unknown[]) {
  const uow: ResidencyUnitOfWork = {
    run: async (scope, fn) => {
      reads.push({ scope });
      return fn({
        members: {
          byUsersInProperty: async (userIds: readonly string[], propertyId: string) => {
            reads.push({ userIds: [...userIds], propertyId });
            return rows.filter((m) => m.userId !== null && userIds.includes(m.userId) && m.propertyId === propertyId);
          },
        },
      } as never);
    },
    resolveJoinCode: async () => null,
  };
  return createResidencyQueries(uow, new FixedClock(new Date('2026-12-12T10:00:00Z')), {
    timezones: async (_t, ids) => new Map(ids.map((id) => [id, 'Asia/Kolkata'] as const)),
  });
}

describe('R27 / OQ-374 memberIdsForUsers (batched, read-only)', () => {
  it('OQ-374: one read for the whole list; each user gets the member memberIdForUser would choose', async () => {
    const reads: unknown[] = [];
    const rows = [
      member('0193a1c2-7b4e-7c1d-9f00-000000000001', U1, 'suspended'),
      member('0193a1c2-7b4e-7c1d-9f00-000000000002', U1, 'active'),
      member('0193a1c2-7b4e-7c1d-9f00-000000000003', U2, 'invited'),
      member('0193a1c2-7b4e-7c1d-9f00-000000000004', U2, 'archived'),
      member('0193a1c2-7b4e-7c1d-9f00-000000000005', U3, 'archived'),
      member('0193a1c2-7b4e-7c1d-9f00-000000000006', U3, 'active', OTHER_PROPERTY),
    ];
    const found = await queries(rows, reads).memberIdsForUsers({
      tenantId: TENANT,
      propertyId: PROPERTY,
      userIds: [U1, U2, U3, U1],
    });
    expect([...found.entries()].sort()).toEqual(
      [
        [U1, '0193a1c2-7b4e-7c1d-9f00-000000000002'],
        [U2, '0193a1c2-7b4e-7c1d-9f00-000000000003'],
      ].sort(),
    );
    expect(reads).toEqual([
      { scope: { tenantId: TENANT, propertyId: null, tenantWide: true } },
      { userIds: [U1, U2, U3], propertyId: PROPERTY },
    ]);
  });

  it('OQ-374: an empty list reads nothing', async () => {
    const reads: unknown[] = [];
    const found = await queries([], reads).memberIdsForUsers({ tenantId: TENANT, propertyId: PROPERTY, userIds: [] });
    expect(found.size).toBe(0);
    expect(reads).toEqual([]);
  });

  it('m12: among several active members of one user the oldest (port order) is chosen', async () => {
    const rows = [
      member('0193a1c2-7b4e-7c1d-9f00-000000000007', U1, 'active'),
      member('0193a1c2-7b4e-7c1d-9f00-000000000008', U1, 'active'),
    ];
    const found = await queries(rows, []).memberIdsForUsers({ tenantId: TENANT, propertyId: PROPERTY, userIds: [U1] });
    expect(found.get(U1)).toBe('0193a1c2-7b4e-7c1d-9f00-000000000007');
  });
});
