import type { Member, Occupancy } from '@propsquare/domain-residency';
import { describe, expect, it } from 'vitest';
import { createResidencyAudienceQueries } from './audience-queries';
import type { ResidencyUnitOfWork } from './ports';

/**
 * I7 slice 7 (COM-04, I7.md "Contexts and published interfaces"): Residency's published audience reads for announcements. Member
 * ids only (never a name or contact), ascending, keyset-paged by `after`; archived members never; occupancies active on the
 * property's day of `asOf` (BR-MNY-06: the zone is read before the transaction). One transaction per call, read-only. Synthetic.
 */
const TENANT = '0193a1c2-7b4e-7c1d-9f00-00000000000a';
const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const OTHER_PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000a2';
const M = (n: number) => `0193a1c2-7b4e-7c1d-9f00-0000000001${String(n).padStart(2, '0')}`;
const U = (n: number) => `0193a1c2-7b4e-7c1d-9f00-0000000002${String(n).padStart(2, '0')}`;
/** 20:00 UTC on 14-12 is 01:30 IST on 15-12: the property's day is the 15th. */
const AS_OF = new Date('2026-12-14T20:00:00.000Z');

const member = (n: number, status: Member['status'] = 'active', propertyId = PROPERTY): Member => ({
  id: M(n),
  tenantId: TENANT,
  propertyId,
  name: `Synthetic ${n}`,
  mobile: null,
  email: null,
  preferredLanguage: 'en',
  notificationPrefs: {} as Member['notificationPrefs'],
  memberNo: null,
  status,
  userId: null,
  version: 1,
});

const occupancy = (
  n: number,
  memberN: number,
  unitN: number,
  type: Occupancy['type'],
  startDate = '2026-01-01',
  endDate: string | null = null,
): Occupancy =>
  ({
    id: `0193a1c2-7b4e-7c1d-9f00-0000000003${String(n).padStart(2, '0')}`,
    tenantId: TENANT,
    propertyId: PROPERTY,
    unitId: U(unitN),
    memberId: M(memberN),
    type,
    startDate,
    endDate,
    isPrimary: true,
    version: 1,
  }) as Occupancy;

function harness() {
  const members = [
    member(1),
    member(2, 'suspended'),
    member(3, 'invited'),
    member(4, 'archived'),
    member(5),
    member(6),
  ];
  const occupancies = [
    occupancy(1, 1, 1, 'owner'),
    occupancy(2, 2, 2, 'tenant_occupant'),
    occupancy(3, 3, 3, 'family'),
    occupancy(4, 4, 4, 'owner'), // archived member: never
    occupancy(5, 5, 5, 'lessee', '2026-12-15'), // starts on the property's day (15th): active
    occupancy(6, 6, 6, 'owner', '2025-01-01', '2026-12-15'), // ended on the 15th (end exclusive): not active
  ];
  const scopes: unknown[] = [];
  const uow: ResidencyUnitOfWork = {
    run: async (scope, fn) => {
      scopes.push(scope);
      return fn({
        members: {
          billable: async () => members.filter((m) => m.status !== 'archived'),
          getMany: async (ids: readonly string[]) => members.filter((m) => ids.includes(m.id)),
        },
        occupancies: {
          forUnits: async (ids: readonly string[]) => occupancies.filter((o) => ids.includes(o.unitId)),
          overlapping: async (from: string, to: string) =>
            occupancies.filter((o) => o.startDate <= to && (o.endDate === null || o.endDate > from)),
        },
      } as never);
    },
    resolveJoinCode: async () => null,
  };
  const q = createResidencyAudienceQueries(uow, {
    timezones: async (_t, ids) =>
      new Map(ids.filter((id) => id === PROPERTY).map((id) => [id, 'Asia/Kolkata'] as const)),
  });
  return { q, scopes, members };
}

const page = (
  filter: Parameters<ReturnType<typeof createResidencyAudienceQueries>['audienceMemberIds']>[0]['filter'],
  after: string | null = null,
  limit = 100,
) => ({
  tenantId: TENANT,
  propertyId: PROPERTY,
  asOf: AS_OF,
  filter,
  after,
  limit,
});

describe('COM-04 ResidencyAudienceQueries.audienceMemberIds', () => {
  it('COM-04: the whole property: every member not archived (invited and suspended included), ascending', async () => {
    const { q, scopes } = harness();
    expect(await q.audienceMemberIds(page({ kind: 'property' }))).toEqual({
      items: [M(1), M(2), M(3), M(5), M(6)],
      next: null,
    });
    expect(scopes).toEqual([{ tenantId: TENANT, propertyId: PROPERTY }]);
  });

  it('COM-04: units: the members with an occupancy of those units active on the property day', async () => {
    const { q } = harness();
    expect(await q.audienceMemberIds(page({ kind: 'units', unitIds: [U(1), U(4), U(5), U(6)] }))).toEqual({
      items: [M(1), M(5)],
      next: null,
    });
    expect(await q.audienceMemberIds(page({ kind: 'units', unitIds: [] }))).toEqual({ items: [], next: null });
  });

  it('COM-04: occupancy types: the active occupancies of those types', async () => {
    const { q } = harness();
    expect(await q.audienceMemberIds(page({ kind: 'occupancy_types', occupancyTypes: ['owner'] }))).toEqual({
      items: [M(1)],
      next: null,
    });
    expect(
      await q.audienceMemberIds(
        page({ kind: 'occupancy_types', occupancyTypes: ['tenant_occupant', 'lessee', 'family'] }),
      ),
    ).toEqual({ items: [M(2), M(3), M(5)], next: null });
  });

  it('COM-04: keyset pages by `after` with the next cursor', async () => {
    const { q } = harness();
    const p1 = await q.audienceMemberIds(page({ kind: 'property' }, null, 2));
    expect(p1).toEqual({ items: [M(1), M(2)], next: M(2) });
    const p2 = await q.audienceMemberIds(page({ kind: 'property' }, p1.next, 2));
    expect(p2).toEqual({ items: [M(3), M(5)], next: M(5) });
    const p3 = await q.audienceMemberIds(page({ kind: 'property' }, p2.next, 2));
    expect(p3).toEqual({ items: [M(6)], next: null });
  });

  it('COM-04: an unknown property (no zone) answers nothing and opens no transaction; a bad limit is a RangeError', async () => {
    const { q, scopes } = harness();
    expect(await q.audienceMemberIds({ ...page({ kind: 'property' }), propertyId: OTHER_PROPERTY })).toEqual({
      items: [],
      next: null,
    });
    await expect(q.audienceMemberIds(page({ kind: 'property' }, null, 0))).rejects.toBeInstanceOf(RangeError);
    expect(scopes).toEqual([]);
  });
});

describe('COM-04 ResidencyAudienceQueries.activeMemberIds', () => {
  it("COM-04: of a member list, this property's members not archived (another property's member is absent)", async () => {
    const { q, members } = harness();
    members.push(member(7, 'active', OTHER_PROPERTY));
    expect(
      await q.activeMemberIds({ tenantId: TENANT, propertyId: PROPERTY, memberIds: [M(7), M(4), M(2), M(1), M(1)] }),
    ).toEqual([M(1), M(2)]);
    expect(await q.activeMemberIds({ tenantId: TENANT, propertyId: PROPERTY, memberIds: [] })).toEqual([]);
  });
});
