import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { amenityVersion, bookingChargeHead, putAmenityWrite } from './support/amenity';
import { auditRows, buildWorld, type TenantWorld, type World } from './support/world';

/**
 * I3 slice 1: amenity catalogue (AMN-01..09 catalogue part, AMN-13, BKG-10 settings). Every endpoint has a happy
 * path, validation, permission, tenant isolation and property isolation case (CLAUDE.md section 13).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
/** A2 (OQ-208): the live charge head a paid price-rule fixture names. */
let p1Head: string;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  p1Head = await bookingChargeHead(h, a.p1, a.admin.accessToken);
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const base = (over: Record<string, unknown> = {}) => ({
  name: `Court ${Math.random().toString(36).slice(2, 8)}`,
  category: 'Sports court',
  mode: 'exclusive',
  slotMinutes: 60,
  bufferMinutes: 0,
  ...over,
});

const createAs = (token: string, propertyId: string, over: Record<string, unknown> = {}) =>
  h.post(`/properties/${propertyId}/amenities`, token, base(over));

const amenityIdOf = async (token: string, propertyId: string, name: string) => {
  const res = await h.get(`/properties/${propertyId}/amenities`, token, { limit: 200 });
  return (res.body.items as Array<{ id: string; name: string }>).find((x) => x.name === name)!.id;
};

describe('AMN-01 create an amenity', () => {
  it('AMN-01: a property manager creates an active exclusive amenity with the defaults (201, version 1)', async () => {
    const res = await createAs(a.pm.accessToken, a.p1, { name: 'Tennis Court', description: 'Clay court' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      name: 'Tennis Court',
      category: 'Sports court',
      mode: 'exclusive',
      capacity: 1,
      status: 'active',
      approvalMode: 'auto_confirm',
      version: 1,
      description: 'Clay court',
      photos: [],
      limits: { advanceWindowDays: 30, minNoticeMinutes: 60 },
      eligibility: { blockDefaulters: false, defaulterDays: 60, memberOnly: false },
    });
    expect(res.body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    const rows = await auditRows(h, `action = 'bookings.amenity.created' AND entity_id = $1`, [res.body.id]);
    expect(rows).toHaveLength(1);
  });

  it('AMN-02: a shared amenity needs a capacity and keeps it', async () => {
    const res = await createAs(a.pm.accessToken, a.p1, { name: 'Pool', mode: 'shared', capacity: 20 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ mode: 'shared', capacity: 20 });
  });

  it('AMN-02: a shared amenity without a capacity is refused with the field named (400 VALIDATION_FAILED)', async () => {
    const res = await createAs(a.pm.accessToken, a.p1, { name: 'Gym', mode: 'shared' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'capacity' })]);
  });

  it('AMN-01: missing or malformed fields are refused before any rule runs (400)', async () => {
    const noName = await h.post(`/properties/${a.p1}/amenities`, a.pm.accessToken, {
      category: 'Pool',
      mode: 'shared',
    });
    expect(noName.status).toBe(400);
    const badMode = await createAs(a.pm.accessToken, a.p1, { name: 'X', mode: 'sometimes' });
    expect(badMode.status).toBe(400);
    const badStatus = await createAs(a.pm.accessToken, a.p1, { name: 'X', status: 'closed' });
    expect(badStatus.status).toBe(400);
  });

  it('AMN-01: two amenities of one property cannot share a name (409 CONFLICT)', async () => {
    await createAs(a.pm.accessToken, a.p1, { name: 'Unique Hall' });
    const dup = await createAs(a.pm.accessToken, a.p1, { name: 'unique hall' });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('CONFLICT');
  });

  it('BR-ACC-01: a front desk user, an accountant and a consumer cannot create amenities (403 FORBIDDEN)', async () => {
    for (const p of [a.frontDesk, a.accountant, a.consumer]) {
      const res = await createAs(p.accessToken, a.p1, { name: `Denied ${p.role}` });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('NFR-08: a tenant admin of another tenant cannot create in this tenant property (404, attempt logged)', async () => {
    const res = await createAs(b.admin.accessToken, a.p1, { name: 'Intruder' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    const logged = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [b.admin.userId]);
    expect(logged.length).toBeGreaterThan(0);
  });

  it('NFR-08: a manager of the club property cannot create in the green meadows property (404)', async () => {
    const res = await createAs(a.pm2.accessToken, a.p1, { name: 'Wrong property' });
    expect(res.status).toBe(404);
  });

  it('ORG-04: a disabled amenities module refuses catalogue calls (403 MODULE_DISABLED)', async () => {
    const pid = a.p2;
    const current = await h.get(`/properties/${pid}`, a.admin.accessToken);
    const off = await h.patch(`/properties/${pid}/modules`, a.admin.accessToken, {
      modules: { booking: false, amenities: false },
      version: current.body.version,
    });
    expect(off.status).toBe(200);
    const res = await createAs(a.pm2.accessToken, pid, { name: 'Module Off' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('MODULE_DISABLED');
    const after = await h.get(`/properties/${pid}`, a.admin.accessToken);
    const on = await h.patch(`/properties/${pid}/modules`, a.admin.accessToken, {
      modules: { amenities: true, booking: true },
      version: after.body.version,
    });
    expect(on.status).toBe(200);
  });
});

describe('AMN-01 read the catalogue', () => {
  it('AMN-01: staff see hidden amenities; consumers do not; under maintenance is visible to consumers', async () => {
    const hidden = await createAs(a.pm.accessToken, a.p1, { name: 'Hidden Room', status: 'hidden' });
    const maint = await createAs(a.pm.accessToken, a.p1, { name: 'Repair Court', status: 'under_maintenance' });
    const staff = await h.get(`/properties/${a.p1}/amenities`, a.pm.accessToken, { limit: 200 });
    const names = (staff.body.items as Array<{ id: string }>).map((x) => x.id);
    expect(names).toEqual(expect.arrayContaining([hidden.body.id, maint.body.id]));
    const consumer = await h.get(`/properties/${a.p1}/amenities`, a.consumer.accessToken, { limit: 200 });
    const visible = (consumer.body.items as Array<{ id: string; status: string }>).map((x) => x.id);
    expect(visible).not.toContain(hidden.body.id);
    expect(visible).toContain(maint.body.id);
    expect((consumer.body.items as Array<{ status: string }>).every((x) => x.status !== 'hidden')).toBe(true);
  });

  it('API-08: lists are cursor paginated (limit and cursor) and status filters apply', async () => {
    const page1 = await h.get(`/properties/${a.p1}/amenities`, a.pm.accessToken, { limit: 1 });
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.pageInfo.hasNextPage).toBe(true);
    const page2 = await h.get(`/properties/${a.p1}/amenities`, a.pm.accessToken, {
      limit: 1,
      cursor: page1.body.pageInfo.nextCursor,
    });
    expect(page2.body.items[0].id).not.toBe(page1.body.items[0].id);
    const maint = await h.get(`/properties/${a.p1}/amenities`, a.pm.accessToken, {
      status: 'under_maintenance',
      limit: 200,
    });
    expect((maint.body.items as Array<{ status: string }>).every((x) => x.status === 'under_maintenance')).toBe(true);
  });

  it('AMN-01: one amenity with its schedule, pricing and cancellation policy; a consumer sees the same view', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const res = await h.get(`/properties/${a.p1}/amenities/${id}`, a.consumer.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.amenity.name).toBe('Tennis Court');
    expect(res.body.pricing).toMatchObject({ basis: 'free', standard: '0' });
    expect(res.body.cancellationPolicy).toEqual([
      { hoursBefore: 24, refundPercent: 100 },
      { hoursBefore: 0, refundPercent: 0 },
    ]);
  });

  it('NFR-08: an amenity of another tenant or another property is not found (404), for every reader', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    expect((await h.get(`/properties/${a.p1}/amenities/${id}`, b.admin.accessToken)).status).toBe(404);
    expect((await h.get(`/properties/${a.p2}/amenities/${id}`, a.admin.accessToken)).status).toBe(404);
    expect((await h.get(`/properties/${a.p1}/amenities/${id}`, a.pm2.accessToken)).status).toBe(404);
  });

  it('NFR-08: a hidden amenity is not found for a consumer (404) but is for staff (200)', async () => {
    const hidden = await amenityIdOf(a.pm.accessToken, a.p1, 'Hidden Room');
    expect((await h.get(`/properties/${a.p1}/amenities/${hidden}`, a.consumer.accessToken)).status).toBe(404);
    expect((await h.get(`/properties/${a.p1}/amenities/${hidden}`, a.frontDesk.accessToken)).status).toBe(200);
  });

  it('BR-ACC-01: a malformed amenity id is not found (404), never a 500', async () => {
    expect((await h.get(`/properties/${a.p1}/amenities/not-a-uuid`, a.pm.accessToken)).status).toBe(404);
  });
});

describe('AMN-01 update an amenity (optimistic version, AMN-02 mode guard)', () => {
  it('AMN-01: a patch with the current version updates the amenity and bumps the version (200)', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const res = await h.patch(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken, {
      version: 1,
      status: 'under_maintenance',
      rulesText: 'Non-marking shoes only',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'under_maintenance', rulesText: 'Non-marking shoes only', version: 2 });
  });

  it('API-08: a stale version answers 409 VERSION_CONFLICT', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const res = await h.patch(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken, { version: 1, name: 'Stale' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('AMN-02: the mode can change when there are no future active bookings (shared capacity required)', async () => {
    const created = await createAs(a.pm.accessToken, a.p1, { name: 'Mode Switch Hall' });
    const res = await h.patch(`/properties/${a.p1}/amenities/${created.body.id}`, a.pm.accessToken, {
      version: 1,
      mode: 'shared',
      capacity: 12,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ mode: 'shared', capacity: 12, version: 2 });
  });

  it('AMN-01: an invalid patch is refused (400) and the amenity is unchanged', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const res = await h.patch(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken, { version: 2, name: '' });
    expect(res.status).toBe(400);
    const again = await h.get(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken);
    expect(again.body.amenity.version).toBe(2);
  });

  it('BR-ACC-01: a front desk user cannot change an amenity (403); a tenant of another tenant gets 404', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    expect(
      (await h.patch(`/properties/${a.p1}/amenities/${id}`, a.frontDesk.accessToken, { version: 2, name: 'X' })).status,
    ).toBe(403);
    expect(
      (await h.patch(`/properties/${a.p1}/amenities/${id}`, b.admin.accessToken, { version: 2, name: 'X' })).status,
    ).toBe(404);
  });

  it('AMN-13: an amenity can be linked to a structure node when the flag is on; an unknown node is refused', async () => {
    await h.put(`/properties/${a.p1}/structure-levels`, a.admin.accessToken, { levels: [{ level: 1, name: 'Tower' }] });
    const tower = await h.post(`/properties/${a.p1}/structure-nodes`, a.admin.accessToken, {
      name: 'Tower Pool',
      parentId: null,
    });
    const linked = await createAs(a.pm.accessToken, a.p1, { name: 'Level Lounge', structureNodeId: tower.body.id });
    expect(linked.status).toBe(201);
    expect(linked.body.structureNodeId).toBe(tower.body.id);
    const unknown = await createAs(a.pm.accessToken, a.p1, {
      name: 'Ghost Lounge',
      structureNodeId: '0193a1c2-7b4e-7c1d-9f00-00000000dead',
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.details).toEqual([expect.objectContaining({ field: 'structureNodeId' })]);
    await h.put(`/properties/${b.p1}/structure-levels`, b.admin.accessToken, { levels: [{ level: 1, name: 'Tower' }] });
    const foreign = await h.post(`/properties/${b.p1}/structure-nodes`, b.admin.accessToken, {
      name: 'Beta Tower',
      parentId: null,
    });
    const cross = await createAs(a.pm.accessToken, a.p1, { name: 'Cross Lounge', structureNodeId: foreign.body.id });
    expect(cross.status).toBe(400);
  });

  it('AMN-13: browse by structure node returns the amenities under it; with the flag off the filter is FEATURE_DISABLED (404)', async () => {
    const tower = await h.get(`/properties/${a.p1}/structure-nodes`, a.admin.accessToken, { level: 1 });
    const towerId = (tower.body.items as Array<{ id: string; name: string }>).find((x) => x.name === 'Tower Pool')!.id;
    const found = await h.get(`/properties/${a.p1}/amenities`, a.pm.accessToken, {
      structureNodeId: towerId,
      limit: 200,
    });
    expect(found.status).toBe(200);
    expect((found.body.items as Array<{ name: string }>).map((x) => x.name)).toEqual(['Level Lounge']);
    await h.put('/platform/feature-flags', w.platformToken, {
      key: 'amn.structure_link',
      enabled: false,
      tenantId: a.tenantId,
    });
    const off = await h.get(`/properties/${a.p1}/amenities`, a.pm.accessToken, { structureNodeId: towerId });
    expect(off.status).toBe(404);
    expect(off.body.error.code).toBe('FEATURE_DISABLED');
    await h.put('/platform/feature-flags', w.platformToken, {
      key: 'amn.structure_link',
      enabled: true,
      tenantId: a.tenantId,
    });
  });
});

describe('m13 amenity bodies carry no photos (AMN-01)', () => {
  it('m13: photos in a create or a patch body are refused (400); the photo endpoints are the only way to attach them', async () => {
    const created = await createAs(a.pm.accessToken, a.p1, { name: 'Photo Refusal Court', photos: [] });
    expect(created.status).toBe(400);
    expect(created.body.error.code).toBe('VALIDATION_FAILED');
    expect(created.body.error.details[0].message).toContain('photos');
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const v = await amenityVersion(h, a.pm.accessToken, a.p1, id);
    const patched = await h.patch(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken, {
      photos: ['0196f000-0000-7000-8000-000000000002'],
      version: v,
    });
    expect(patched.status).toBe(400);
    expect(patched.body.error.details[0].message).toContain('photos');
    expect(await amenityVersion(h, a.pm.accessToken, a.p1, id)).toBe(v);
  });
});

describe('m16 browse by structure node pages through every match (AMN-13)', () => {
  it('m16: five amenities under one node, limit 2: three pages, every match once, the last page has no cursor', async () => {
    await h.put(`/properties/${a.p1}/structure-levels`, a.admin.accessToken, { levels: [{ level: 1, name: 'Wing' }] });
    const wing = await h.post(`/properties/${a.p1}/structure-nodes`, a.admin.accessToken, {
      name: 'Wing M16',
      parentId: null,
    });
    expect(wing.status).toBe(201);
    const names = ['M16 Alpha', 'M16 Bravo', 'M16 Charlie', 'M16 Delta', 'M16 Echo'];
    for (const name of names) {
      expect((await createAs(a.pm.accessToken, a.p1, { name, structureNodeId: wing.body.id })).status).toBe(201);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    const pageSizes: number[] = [];
    for (let page = 0; page < 5; page++) {
      const res = await h.get(`/properties/${a.p1}/amenities`, a.pm.accessToken, {
        structureNodeId: wing.body.id,
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      expect(res.status).toBe(200);
      pageSizes.push(res.body.items.length);
      seen.push(...(res.body.items as Array<{ name: string }>).map((x) => x.name));
      cursor = res.body.pageInfo.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(pageSizes).toEqual([2, 2, 1]);
    expect(seen).toEqual(names);
  });
});

describe('AMN-03 weekly hours (schedule)', () => {
  it('AMN-03: a manager sets several windows per day; the response lists them in order (200)', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const res = await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/schedule`, a.pm.accessToken, {
      windows: [
        { weekday: 1, opens: '06:00', closes: '09:00' },
        { weekday: 1, opens: '17:00', closes: '21:00' },
        { weekday: 6, opens: '07:00', closes: '12:00' },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.windows).toEqual([
      { weekday: 1, opens: '06:00', closes: '09:00' },
      { weekday: 1, opens: '17:00', closes: '21:00' },
      { weekday: 6, opens: '07:00', closes: '12:00' },
    ]);
    const detail = await h.get(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken);
    expect(detail.body.schedule).toHaveLength(3);
  });

  it('AMN-03: overlapping windows, a bad time and an unknown weekday are refused (400)', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const overlap = await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/schedule`, a.pm.accessToken, {
      windows: [
        { weekday: 2, opens: '06:00', closes: '10:00' },
        { weekday: 2, opens: '09:00', closes: '12:00' },
      ],
    });
    expect(overlap.status).toBe(400);
    const badTime = await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/schedule`, a.pm.accessToken, {
      windows: [{ weekday: 2, opens: '25:00', closes: '26:00' }],
    });
    expect(badTime.status).toBe(400);
    const badDay = await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/schedule`, a.pm.accessToken, {
      windows: [{ weekday: 9, opens: '06:00', closes: '07:00' }],
    });
    expect(badDay.status).toBe(400);
  });

  it('BR-ACC-01: a front desk user cannot set hours (403); another tenant gets 404', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    expect(
      (
        await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/schedule`, a.frontDesk.accessToken, {
          windows: [],
        })
      ).status,
    ).toBe(403);
    expect(
      (await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/schedule`, b.admin.accessToken, { windows: [] }))
        .status,
    ).toBe(404);
    expect(
      (await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/schedule`, a.pm2.accessToken, { windows: [] }))
        .status,
    ).toBe(404);
  });
  it('m10: the schedule write needs the amenity version (400 without it); a stale one is 409 and changes nothing; a write bumps the version', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const before = await h.get(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken);
    const v = before.body.amenity.version as number;
    const missing = await h.put(`/properties/${a.p1}/amenities/${id}/schedule`, a.pm.accessToken, { windows: [] });
    expect(missing.status).toBe(400);
    const stale = await h.put(`/properties/${a.p1}/amenities/${id}/schedule`, a.pm.accessToken, {
      windows: [{ weekday: 3, opens: '06:00', closes: '07:00' }],
      version: v + 5,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const unchanged = await h.get(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken);
    expect(unchanged.body.schedule).toEqual(before.body.schedule);
    expect(unchanged.body.amenity.version).toBe(v);
    const ok = await h.put(`/properties/${a.p1}/amenities/${id}/schedule`, a.pm.accessToken, {
      windows: [{ weekday: 3, opens: '06:00', closes: '07:00' }],
      version: v,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.amenityVersion).toBe(v + 1);
    const after = await h.get(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken);
    expect(after.body.amenity.version).toBe(v + 1);
  });
});

describe('AMN-03 blackout periods', () => {
  const day = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
  const blackout = { startsAt: `${day}T04:00:00.000Z`, endsAt: `${day}T05:00:00.000Z`, reason: 'Re-surfacing' };

  it('AMN-03: a manager adds a blackout with a reason (201) and it is listed', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const res = await h.post(`/properties/${a.p1}/amenities/${id}/blackouts`, a.pm.accessToken, blackout);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ reason: 'Re-surfacing', closure: false });
    const list = await h.get(`/properties/${a.p1}/amenities/${id}/blackouts`, a.pm.accessToken);
    expect(list.body.items.map((x: { id: string }) => x.id)).toContain(res.body.id);
  });

  it('AMN-03: an end before the start or an empty reason is refused (400)', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const reversed = await h.post(`/properties/${a.p1}/amenities/${id}/blackouts`, a.pm.accessToken, {
      ...blackout,
      startsAt: blackout.endsAt,
      endsAt: blackout.startsAt,
    });
    expect(reversed.status).toBe(400);
    const noReason = await h.post(`/properties/${a.p1}/amenities/${id}/blackouts`, a.pm.accessToken, {
      ...blackout,
      reason: '  ',
    });
    expect(noReason.status).toBe(400);
  });

  it('AMN-03: a future blackout can be removed (200); a blackout of another amenity is not found (404)', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const other = await amenityIdOf(a.pm.accessToken, a.p1, 'Pool');
    const created = await h.post(`/properties/${a.p1}/amenities/${id}/blackouts`, a.pm.accessToken, {
      ...blackout,
      reason: 'Temporary',
    });
    const wrong = await h.del(`/properties/${a.p1}/amenities/${other}/blackouts/${created.body.id}`, a.pm.accessToken);
    expect(wrong.status).toBe(404);
    const res = await h.del(`/properties/${a.p1}/amenities/${id}/blackouts/${created.body.id}`, a.pm.accessToken);
    expect(res.status).toBe(200);
  });

  it('AMN-03: a blackout that has started cannot be removed (409 INVALID_STATE)', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const past = await h.post(`/properties/${a.p1}/amenities/${id}/blackouts`, a.pm.accessToken, {
      startsAt: '2020-01-01T04:00:00.000Z',
      endsAt: '2020-01-01T05:00:00.000Z',
      reason: 'Old',
    });
    expect(past.status).toBe(201);
    const res = await h.del(`/properties/${a.p1}/amenities/${id}/blackouts/${past.body.id}`, a.pm.accessToken);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('INVALID_STATE');
  });

  it('NFR-08: blackouts are invisible across tenants and properties', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    expect((await h.get(`/properties/${a.p1}/amenities/${id}/blackouts`, b.admin.accessToken)).status).toBe(404);
    expect((await h.post(`/properties/${a.p1}/amenities/${id}/blackouts`, a.pm2.accessToken, blackout)).status).toBe(
      404,
    );
  });
});

describe('AMN-04 price rules and AMN-08 cancellation policy', () => {
  it('AMN-04: a paid per-slot rate with a weekend and a peak rate is stored and returned (200)', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const res = await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/price-rules`, a.pm.accessToken, {
      basis: 'per_slot',
      standard: '50000',
      weekend: '70000',
      peak: { weekdays: [1, 2, 3, 4, 5], from: '18:00', to: '22:00', amount: '80000' },
      deposit: '100000',
      chargeHeadId: p1Head,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ basis: 'per_slot', standard: '50000', weekend: '70000', deposit: '100000' });
    expect(res.body.peak).toMatchObject({ weekdays: [1, 2, 3, 4, 5], from: '18:00', to: '22:00', amount: '80000' });
  });

  it('AMN-04: a free amenity cannot carry a rate; a paid one needs a rate (400)', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const freeWithRate = await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/price-rules`, a.pm.accessToken, {
      basis: 'free',
      standard: '500',
    });
    expect(freeWithRate.status).toBe(400);
    const paidNoRate = await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/price-rules`, a.pm.accessToken, {
      basis: 'per_hour',
      standard: '0',
    });
    expect(paidNoRate.status).toBe(400);
    const badAmount = await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/price-rules`, a.pm.accessToken, {
      basis: 'per_hour',
      standard: '12.50',
    });
    expect(badAmount.status).toBe(400);
  });

  it('AMN-08: refund tiers are stored in order (200); a later cancellation may not refund more (400)', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const ok = await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/cancellation-policy`, a.pm.accessToken, {
      tiers: [
        { hoursBefore: 0, refundPercent: 0 },
        { hoursBefore: 48, refundPercent: 100 },
        { hoursBefore: 12, refundPercent: 50 },
      ],
    });
    expect(ok.status).toBe(200);
    expect(ok.body.tiers.map((t: { hoursBefore: number }) => t.hoursBefore)).toEqual([48, 12, 0]);
    const rising = await putAmenityWrite(
      h,
      `/properties/${a.p1}/amenities/${id}/cancellation-policy`,
      a.pm.accessToken,
      {
        tiers: [
          { hoursBefore: 48, refundPercent: 20 },
          { hoursBefore: 12, refundPercent: 90 },
        ],
      },
    );
    expect(rising.status).toBe(400);
  });

  it('m10: price rules and the policy need the amenity version; a stale one is 409 and a write bumps the version', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const v = await amenityVersion(h, a.pm.accessToken, a.p1, id);
    const priceMissing = await h.put(`/properties/${a.p1}/amenities/${id}/price-rules`, a.pm.accessToken, {
      basis: 'free',
      standard: '0',
    });
    expect(priceMissing.status).toBe(400);
    const priceStale = await h.put(`/properties/${a.p1}/amenities/${id}/price-rules`, a.pm.accessToken, {
      basis: 'per_hour',
      standard: '30000',
      version: v + 5,
    });
    expect(priceStale.status).toBe(409);
    expect(priceStale.body.error.code).toBe('VERSION_CONFLICT');
    const priceOk = await h.put(`/properties/${a.p1}/amenities/${id}/price-rules`, a.pm.accessToken, {
      basis: 'per_hour',
      standard: '30000',
      chargeHeadId: p1Head,
      version: v,
    });
    expect(priceOk.status).toBe(200);
    expect(priceOk.body.amenityVersion).toBe(v + 1);
    const policyStale = await h.put(`/properties/${a.p1}/amenities/${id}/cancellation-policy`, a.pm.accessToken, {
      tiers: [{ hoursBefore: 0, refundPercent: 0 }],
      version: v,
    });
    expect(policyStale.status).toBe(409);
    expect(policyStale.body.error.code).toBe('VERSION_CONFLICT');
    const policyOk = await h.put(`/properties/${a.p1}/amenities/${id}/cancellation-policy`, a.pm.accessToken, {
      tiers: [{ hoursBefore: 0, refundPercent: 0 }],
      version: v + 1,
    });
    expect(policyOk.status).toBe(200);
    expect(policyOk.body.amenityVersion).toBe(v + 2);
    expect(await amenityVersion(h, a.pm.accessToken, a.p1, id)).toBe(v + 2);
  });

  it('BR-ACC-01: a consumer cannot change prices or policy (403); another property gets 404', async () => {
    const id = await amenityIdOf(a.pm.accessToken, a.p1, 'Tennis Court');
    const body = { basis: 'free', standard: '0' };
    expect(
      (await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/price-rules`, a.consumer.accessToken, body))
        .status,
    ).toBe(403);
    expect(
      (await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/price-rules`, b.pm.accessToken, body)).status,
    ).toBe(404);
    expect(
      (
        await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/cancellation-policy`, a.consumer.accessToken, {
          tiers: [{ hoursBefore: 0, refundPercent: 0 }],
        })
      ).status,
    ).toBe(403);
  });
});

describe('@concurrency m10 amenity version guards hours, prices and policy', () => {
  it('@concurrency m10: parallel hour writes that read the same version: exactly one wins, the version moves by one', async () => {
    const created = await createAs(a.pm.accessToken, a.p1, { name: 'Concurrent Court' });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const v = created.body.version as number;
    const writes = Array.from({ length: 6 }, (_, i) =>
      h.put(`/properties/${a.p1}/amenities/${id}/schedule`, a.pm.accessToken, {
        windows: [{ weekday: 4, opens: `0${i}:00`, closes: `0${i}:30` }],
        version: v,
      }),
    );
    const results = await Promise.all(writes);
    const won = results.filter((r) => r.status === 200);
    const lost = results.filter((r) => r.status === 409);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(5);
    expect(lost.every((r) => r.body.error.code === 'VERSION_CONFLICT')).toBe(true);
    expect(await amenityVersion(h, a.pm.accessToken, a.p1, id)).toBe(v + 1);
  });
});

describe('BKG-10 booking settings (reminders, grace, hold)', () => {
  it('BKG-10: the defaults are 24 and 2 hours, 30 minutes grace and 10 minutes hold; version 0 until saved', async () => {
    const res = await h.get(`/properties/${a.p1}/booking-settings`, a.frontDesk.accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reminderOffsetsHours: [24, 2], graceMinutes: 30, holdMinutes: 10, version: 0 });
  });

  it('BKG-10: a manager saves new offsets with version 0 (200) and a stale save is a conflict (409)', async () => {
    const saved = await h.patch(`/properties/${a.p1}/booking-settings`, a.pm.accessToken, {
      version: 0,
      reminderOffsetsHours: [48, 2],
      graceMinutes: 15,
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ reminderOffsetsHours: [48, 2], graceMinutes: 15, holdMinutes: 10, version: 1 });
    const stale = await h.patch(`/properties/${a.p1}/booking-settings`, a.pm.accessToken, {
      version: 0,
      graceMinutes: 5,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('BKG-10: out-of-range values are refused (400); a front desk user cannot change them (403)', async () => {
    const bad = await h.patch(`/properties/${a.p1}/booking-settings`, a.pm.accessToken, { version: 1, holdMinutes: 0 });
    expect(bad.status).toBe(400);
    const denied = await h.patch(`/properties/${a.p1}/booking-settings`, a.frontDesk.accessToken, {
      version: 1,
      graceMinutes: 1,
    });
    expect(denied.status).toBe(403);
    expect((await h.get(`/properties/${a.p1}/booking-settings`, a.consumer.accessToken)).status).toBe(403);
    expect((await h.get(`/properties/${a.p1}/booking-settings`, b.admin.accessToken)).status).toBe(404);
  });

  it('NFR-08: settings of one property are not visible from a sibling property (404 for the club manager)', async () => {
    expect((await h.get(`/properties/${a.p1}/booking-settings`, a.pm2.accessToken)).status).toBe(404);
  });
});
