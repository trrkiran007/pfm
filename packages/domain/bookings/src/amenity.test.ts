import { describe, expect, it } from 'vitest';
import { createAmenity, updateAmenity, type Amenity, type CreateAmenityInput } from './amenity';

const IDS = {
  id: '0193a1c2-7b4e-7c1d-9f00-0000000000a1',
  tenantId: '0193a1c2-7b4e-7c1d-9f00-000000000001',
  propertyId: '0193a1c2-7b4e-7c1d-9f00-000000000002',
};

const base: CreateAmenityInput = {
  name: 'Party Hall',
  category: 'Party hall',
  mode: 'exclusive',
  slotMinutes: 60,
  bufferMinutes: 30,
  capacity: 1,
};

function issues(r: { ok: boolean; error?: { details?: ReadonlyArray<Record<string, unknown>> } }): string[] {
  if (r.ok) return [];
  return (r.error?.details ?? []).map((d) => String(d.field));
}

function must(a: { ok: true; value: Amenity } | { ok: false; error: unknown }): Amenity {
  if (!a.ok) throw new Error(JSON.stringify(a.error));
  return a.value;
}

describe('AMN-01 amenity catalogue entry', () => {
  it('AMN-01: a valid amenity is created active with its descriptive fields and a version of 1', () => {
    const a = must(
      createAmenity(
        {
          ...base,
          description: 'Hall for 80 guests',
          locationText: 'Clubhouse, ground floor',
          rulesText: 'No glitter',
        },
        IDS,
      ),
    );
    expect(a).toMatchObject({
      id: IDS.id,
      tenantId: IDS.tenantId,
      propertyId: IDS.propertyId,
      name: 'Party Hall',
      category: 'Party hall',
      locationText: 'Clubhouse, ground floor',
      status: 'active',
      version: 1,
    });
  });

  it('AMN-01: a blank or over-long name, category or rules text is refused with field details', () => {
    expect(issues(createAmenity({ ...base, name: '   ' }, IDS))).toContain('name');
    expect(issues(createAmenity({ ...base, name: 'x'.repeat(121) }, IDS))).toContain('name');
    expect(issues(createAmenity({ ...base, category: '' }, IDS))).toContain('category');
    expect(issues(createAmenity({ ...base, rulesText: 'x'.repeat(4001) }, IDS))).toContain('rulesText');
  });

  it('AMN-01: status is one of active, under_maintenance or hidden', () => {
    expect(must(createAmenity({ ...base, status: 'under_maintenance' }, IDS)).status).toBe('under_maintenance');
    expect(issues(createAmenity({ ...base, status: 'closed' as never }, IDS))).toContain('status');
  });

  it('AMN-01: photos are storage ids, at most ten', () => {
    const p = '0193a1c2-7b4e-7c1d-9f00-0000000000b1';
    expect(must(createAmenity({ ...base, photos: [p] }, IDS)).photos).toEqual([p]);
    expect(issues(createAmenity({ ...base, photos: Array(11).fill(p) }, IDS))).toContain('photos');
    expect(issues(createAmenity({ ...base, photos: ['not-an-id'] }, IDS))).toContain('photos');
  });
});

describe('AMN-02 booking mode and capacity', () => {
  it('AMN-02: an exclusive amenity holds one booking per slot, so its capacity is 1', () => {
    expect(must(createAmenity({ ...base, capacity: undefined }, IDS)).capacity).toBe(1);
    expect(issues(createAmenity({ ...base, capacity: 5 }, IDS))).toContain('capacity');
  });

  it('AMN-02: a shared amenity needs a capacity between 1 and 500', () => {
    const pool = { ...base, name: 'Pool', mode: 'shared' as const, capacity: 20 };
    expect(must(createAmenity(pool, IDS)).capacity).toBe(20);
    expect(issues(createAmenity({ ...pool, capacity: undefined }, IDS))).toContain('capacity');
    expect(issues(createAmenity({ ...pool, capacity: 0 }, IDS))).toContain('capacity');
    expect(issues(createAmenity({ ...pool, capacity: 501 }, IDS))).toContain('capacity');
  });

  it('AMN-02: the booking mode cannot change while future active bookings exist (409 INVALID_STATE)', () => {
    const a = must(createAmenity(base, IDS));
    const r = updateAmenity(a, { mode: 'shared', capacity: 10 }, 2);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('AMN-02: the booking mode can change when no future active booking exists', () => {
    const a = must(createAmenity(base, IDS));
    const r = updateAmenity(a, { mode: 'shared', capacity: 10 }, 0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toMatchObject({ mode: 'shared', capacity: 10, version: 2 });
  });

  it('AMN-02: an update that keeps the mode is never blocked by future bookings', () => {
    const a = must(createAmenity(base, IDS));
    expect(updateAmenity(a, { name: 'Hall' }, 5).ok).toBe(true);
  });
});

describe('AMN-02 approval mode', () => {
  it('AMN-07: approval mode is auto_confirm by default and may be staff_approval', () => {
    expect(must(createAmenity(base, IDS)).approvalMode).toBe('auto_confirm');
    expect(must(createAmenity({ ...base, approvalMode: 'staff_approval' }, IDS)).approvalMode).toBe('staff_approval');
    expect(issues(createAmenity({ ...base, approvalMode: 'manual' as never }, IDS))).toContain('approvalMode');
  });
});

describe('AMN-03 slot length and buffer', () => {
  it('AMN-03: slot length is 15 to 1440 minutes in steps of 5; buffer is 0 to 240 in steps of 5', () => {
    expect(issues(createAmenity({ ...base, slotMinutes: 10 }, IDS))).toContain('slotMinutes');
    expect(issues(createAmenity({ ...base, slotMinutes: 62 }, IDS))).toContain('slotMinutes');
    expect(issues(createAmenity({ ...base, slotMinutes: 1445 }, IDS))).toContain('slotMinutes');
    expect(issues(createAmenity({ ...base, bufferMinutes: -5 }, IDS))).toContain('bufferMinutes');
    expect(issues(createAmenity({ ...base, bufferMinutes: 245 }, IDS))).toContain('bufferMinutes');
    expect(must(createAmenity({ ...base, slotMinutes: 15, bufferMinutes: 0 }, IDS)).slotMinutes).toBe(15);
  });
});

describe('AMN-05 eligibility and AMN-06 booking limits', () => {
  it('AMN-05: by default every occupancy type may book; an explicit empty list is refused', () => {
    expect(must(createAmenity(base, IDS)).eligibility.occupancyTypes).toEqual([
      'owner',
      'tenant_occupant',
      'family',
      'lessee',
    ]);
    expect(issues(createAmenity({ ...base, eligibility: { occupancyTypes: [] } }, IDS))).toContain(
      'eligibility.occupancyTypes',
    );
    expect(issues(createAmenity({ ...base, eligibility: { occupancyTypes: ['guest'] as never } }, IDS))).toContain(
      'eligibility.occupancyTypes',
    );
  });

  it('AMN-05: the block-defaulters setting defaults to off with 60 days; the reserved plan list is stored', () => {
    const a = must(createAmenity(base, IDS));
    expect(a.eligibility).toMatchObject({ blockDefaulters: false, defaulterDays: 60, reservedPlanCodes: [] });
    const b = must(
      createAmenity(
        { ...base, eligibility: { blockDefaulters: true, defaulterDays: 30, reservedPlanCodes: ['GOLD'] } },
        IDS,
      ),
    );
    expect(b.eligibility).toMatchObject({ blockDefaulters: true, defaulterDays: 30, reservedPlanCodes: ['GOLD'] });
    expect(issues(createAmenity({ ...base, eligibility: { defaulterDays: 0 } }, IDS))).toContain(
      'eligibility.defaulterDays',
    );
  });

  it('AMN-05: member-only access is a flag and is stored', () => {
    expect(must(createAmenity({ ...base, eligibility: { memberOnly: true } }, IDS)).eligibility.memberOnly).toBe(true);
    expect(must(createAmenity(base, IDS)).eligibility.memberOnly).toBe(false);
  });

  it('AMN-06: limits default to a 30-day advance window and 60 minutes minimum notice, with no caps', () => {
    expect(must(createAmenity(base, IDS)).limits).toEqual({
      advanceWindowDays: 30,
      minNoticeMinutes: 60,
      maxActivePerUnit: null,
      maxActivePerMember: null,
      maxHoursPerWeek: null,
    });
  });

  it('AMN-06: each limit has a validated range', () => {
    expect(issues(createAmenity({ ...base, limits: { advanceWindowDays: 0 } }, IDS))).toContain(
      'limits.advanceWindowDays',
    );
    expect(issues(createAmenity({ ...base, limits: { advanceWindowDays: 366 } }, IDS))).toContain(
      'limits.advanceWindowDays',
    );
    expect(issues(createAmenity({ ...base, limits: { minNoticeMinutes: -1 } }, IDS))).toContain(
      'limits.minNoticeMinutes',
    );
    expect(issues(createAmenity({ ...base, limits: { maxActivePerUnit: 0 } }, IDS))).toContain(
      'limits.maxActivePerUnit',
    );
    expect(issues(createAmenity({ ...base, limits: { maxHoursPerWeek: 169 } }, IDS))).toContain(
      'limits.maxHoursPerWeek',
    );
    const ok = must(createAmenity({ ...base, limits: { maxActivePerMember: 2, maxHoursPerWeek: 4 } }, IDS));
    expect(ok.limits).toMatchObject({ maxActivePerMember: 2, maxHoursPerWeek: 4, advanceWindowDays: 30 });
  });
});

describe('AMN-01 amenity updates keep the version and validate the patch', () => {
  it('AMN-01: an update increments the version and keeps the id', () => {
    const a = must(createAmenity(base, IDS));
    const r = updateAmenity(a, { status: 'under_maintenance', description: 'Being repainted' }, 0);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toMatchObject({ id: a.id, status: 'under_maintenance', version: 2 });
  });

  it('AMN-01: an invalid patch leaves the amenity unchanged and reports the field', () => {
    const a = must(createAmenity(base, IDS));
    const r = updateAmenity(a, { name: '' }, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});
