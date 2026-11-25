import type { Member } from '@propsquare/domain-residency';
import { FixedClock } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { createResidencyQueries } from './queries';
import type { ResidencyUnitOfWork } from './ports';

const PROPERTY = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
const TENANT = '0193a1c2-7b4e-7c1d-9f00-00000000000a';
const USER = '0193a1c2-7b4e-7c1d-9f00-0000000000u1';

function member(id: string, status: Member['status']): Member {
  return {
    id,
    tenantId: TENANT,
    propertyId: PROPERTY,
    name: `Member ${id}`,
    mobile: null,
    email: null,
    preferredLanguage: 'en',
    notificationPrefs: {} as Member['notificationPrefs'],
    memberNo: null,
    status,
    userId: USER,
    version: 1,
  };
}

/** A unit of work whose members repository returns the given list in the order the port promises (oldest first). */
function uowWith(members: Member[]): ResidencyUnitOfWork {
  return {
    run: async (_scope, fn) => fn({ members: { byUserInTenant: async () => members } } as never),
    resolveJoinCode: async () => null,
  };
}

const memberIdFor = (members: Member[]) =>
  createResidencyQueries(
    uowWith(members),
    new FixedClock(new Date('2026-11-22T10:00:00Z')),
    zonesOf('Asia/Kolkata'),
  ).memberIdForUser({
    tenantId: TENANT,
    propertyId: PROPERTY,
    userId: USER,
  });

describe('MEM-09 / BKG-09 memberIdForUser is deterministic (m12)', () => {
  it('m12: Given an active member and an older suspended one, Then the active member is chosen', async () => {
    const id = await memberIdFor([
      member('0193a1c2-7b4e-7c1d-9f00-000000000001', 'suspended'),
      member('0193a1c2-7b4e-7c1d-9f00-000000000002', 'active'),
    ]);
    expect(id).toBe('0193a1c2-7b4e-7c1d-9f00-000000000002');
  });

  it('m12: Given several active members, Then the oldest (first in the port order by created_at, id) is chosen every time', async () => {
    const list = [
      member('0193a1c2-7b4e-7c1d-9f00-000000000003', 'active'),
      member('0193a1c2-7b4e-7c1d-9f00-000000000004', 'active'),
    ];
    expect(await memberIdFor(list)).toBe('0193a1c2-7b4e-7c1d-9f00-000000000003');
    expect(await memberIdFor([...list].reverse())).toBe('0193a1c2-7b4e-7c1d-9f00-000000000004');
  });

  it('m12: Given only archived members, Then no member is chosen', async () => {
    expect(await memberIdFor([member('0193a1c2-7b4e-7c1d-9f00-000000000005', 'archived')])).toBeNull();
  });
});

/** A unit of work whose occupancy repository returns the given occupancies for any unit. */
function uowWithOccupancies(rows: Array<Record<string, unknown>>): ResidencyUnitOfWork {
  return {
    run: async (_scope, fn) => fn({ occupancies: { forUnits: async () => rows } } as never),
    resolveJoinCode: async () => null,
  };
}

const zonesOf = (zone: string) => ({
  timezones: async (_tenantId: string, ids: readonly string[]) => new Map(ids.map((id) => [id, zone] as const)),
});

describe('D2 published occupancy queries use the property-local date (BR-MNY-06)', () => {
  const primaryRow = {
    unitId: '0193a1c2-7b4e-7c1d-9f00-0000000000u2',
    memberId: '0193a1c2-7b4e-7c1d-9f00-000000000009',
    isPrimary: true,
    startDate: '2026-01-01',
    endDate: null,
  };

  it('D2: at 00:30 IST a primary occupancy changed effective IST-today is in force (the UTC day is yesterday)', async () => {
    const changed = { ...primaryRow, startDate: '2026-11-25' };
    const queries = createResidencyQueries(
      uowWithOccupancies([changed]),
      new FixedClock(new Date('2026-11-24T19:00:00Z')),
      zonesOf('Asia/Kolkata'),
    );
    expect(
      await queries.getPrimaryOccupants(TENANT, PROPERTY, [changed.unitId], new Date('2026-11-24T19:00:00Z')),
    ).toEqual([{ unitId: changed.unitId, memberId: changed.memberId }]);
  });

  it('D2: a zone west of UTC: a primary occupancy that ends on the local day is still in force on that day', async () => {
    const ending = { ...primaryRow, endDate: '2026-11-25' };
    const queries = createResidencyQueries(
      uowWithOccupancies([ending]),
      new FixedClock(new Date('2026-11-25T07:30:00Z')),
      zonesOf('America/Los_Angeles'),
    );
    expect(
      await queries.getPrimaryOccupants(TENANT, PROPERTY, [ending.unitId], new Date('2026-11-25T07:30:00Z')),
    ).toEqual([{ unitId: ending.unitId, memberId: ending.memberId }]);
  });
});
