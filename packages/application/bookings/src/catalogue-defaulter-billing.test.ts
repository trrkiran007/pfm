import { createAmenity, type Amenity } from '@propsquare/domain-bookings';
import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { CatalogueService } from './catalogue-service';
import type { BookingsDeps, BookingsTx, BookingsUnitOfWork } from './ports';

/**
 * I6 slice 7 fix F12 (OQ-289, owner ruling R31, BR-BKG-06, AMN-05): an amenity's defaulter block cannot be turned on while billing
 * is switched off for its property: creating an amenity with `blockDefaulters` true, or updating it from off to on, is 422
 * DEFAULTER_BLOCK_NEEDS_BILLING and nothing is written. Billing is read through the tenancy module port before the write
 * transaction (no cross-context call under a bookings lock). A block already on may stay on (other fields still change) or be
 * turned off. With billing on nothing changes. Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const META = { requestId: 'r-f12', ip: null, userAgent: null } as never;
const staff: Actor = {
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: P,
  grants: [{ role: 'PROPERTY_MANAGER', tenantId: TENANT, propertyId: P } satisfies Grant],
};

const amenityOf = (block: boolean): Amenity => {
  const r = createAmenity(
    { name: 'Party Hall', category: 'Hall', mode: 'exclusive', eligibility: { blockDefaulters: block } },
    { id: AMENITY, tenantId: TENANT, propertyId: P },
  );
  if (!r.ok) throw new Error('fixture');
  return r.value;
};

interface Probe {
  billing: boolean;
  amenity: Amenity;
  inserted: Amenity[];
  audits: string[];
  open: boolean;
  moduleCallsInTx: number;
}

function fakeDeps(probe: Probe): BookingsDeps {
  const uow: BookingsUnitOfWork = {
    async run(_scope, fn) {
      probe.open = true;
      const tx = {
        amenities: {
          get: async (id: string) => (id === AMENITY ? probe.amenity : null),
          insert: async (a: Amenity) => {
            probe.inserted.push(a);
          },
          update: async (a: Amenity, expected: number) => {
            if (probe.amenity.version !== expected) return false;
            probe.amenity = a;
            return true;
          },
        },
        audit: {
          record: async (e: { action: string }) => {
            probe.audits.push(e.action);
          },
        },
      } as unknown as BookingsTx;
      try {
        return await fn(tx);
      } finally {
        probe.open = false;
      }
    },
    storedIdempotency: async () => null,
  };
  return {
    uow,
    denials: { recordDenied: async () => undefined },
    ids: { next: () => AMENITY },
    clock: { now: () => new Date('2026-12-03T06:00:00Z') },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', hasUnits: true }) },
    modules: {
      isEnabled: async (_t: string, _p: string, m: string) => {
        if (probe.open) probe.moduleCallsInTx += 1;
        return m === 'billing' ? probe.billing : true;
      },
    },
    flags: { isEnabled: async () => true },
  } as unknown as BookingsDeps;
}

const newProbe = (billing: boolean, block = false): Probe => ({
  billing,
  amenity: amenityOf(block),
  inserted: [],
  audits: [],
  open: false,
  moduleCallsInTx: 0,
});

const expectNeedsBilling = (r: { ok: boolean; error?: { code: string; details?: unknown } }) => {
  expect(r.ok).toBe(false);
  expect(r.error?.code).toBe('DEFAULTER_BLOCK_NEEDS_BILLING');
  expect(r.error?.details).toEqual([
    { field: 'eligibility.blockDefaulters', module: 'billing', message: 'needs the billing module' },
  ]);
};

describe('OQ-289 / R31 the defaulter block cannot be turned on while billing is off', () => {
  it('OQ-289: creating an amenity with the block on while billing is off is 422 DEFAULTER_BLOCK_NEEDS_BILLING; nothing written', async () => {
    const probe = newProbe(false);
    const r = await new CatalogueService(fakeDeps(probe)).createAmenity(
      staff,
      P,
      { name: 'Hall', category: 'Hall', mode: 'exclusive', eligibility: { blockDefaulters: true } } as never,
      META,
    );
    expectNeedsBilling(r as never);
    expect(probe.inserted).toEqual([]);
    expect(probe.audits).toEqual([]);
    expect(probe.moduleCallsInTx).toBe(0);
  });

  it('OQ-289: creating with the block off while billing is off, and with the block on while billing is on, are allowed', async () => {
    for (const [billing, block] of [
      [false, false],
      [true, true],
    ] as const) {
      const probe = newProbe(billing);
      const r = await new CatalogueService(fakeDeps(probe)).createAmenity(
        staff,
        P,
        { name: 'Hall', category: 'Hall', mode: 'exclusive', eligibility: { blockDefaulters: block } } as never,
        META,
      );
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(probe.inserted).toHaveLength(1);
    }
  });

  it('OQ-289: updating the block from off to on while billing is off is 422; nothing written', async () => {
    const probe = newProbe(false, false);
    const r = await new CatalogueService(fakeDeps(probe)).updateAmenity(
      staff,
      P,
      AMENITY,
      { eligibility: { blockDefaulters: true } } as never,
      1,
      META,
    );
    expectNeedsBilling(r as never);
    expect(probe.amenity.eligibility.blockDefaulters).toBe(false);
    expect(probe.audits).toEqual([]);
    expect(probe.moduleCallsInTx).toBe(0);
  });

  it('OQ-289: with billing off a block already on may stay on while other fields change, or be turned off', async () => {
    const stays = newProbe(false, true);
    const renamed = await new CatalogueService(fakeDeps(stays)).updateAmenity(
      staff,
      P,
      AMENITY,
      { name: 'Renamed Hall', eligibility: { blockDefaulters: true } } as never,
      1,
      META,
    );
    expect(renamed.ok, JSON.stringify(renamed)).toBe(true);
    const off = newProbe(false, true);
    const turnedOff = await new CatalogueService(fakeDeps(off)).updateAmenity(
      staff,
      P,
      AMENITY,
      { eligibility: { blockDefaulters: false } } as never,
      1,
      META,
    );
    expect(turnedOff.ok, JSON.stringify(turnedOff)).toBe(true);
    expect(off.amenity.eligibility.blockDefaulters).toBe(false);
  });

  it('OQ-289: with billing on the block is turned on as before', async () => {
    const probe = newProbe(true, false);
    const r = await new CatalogueService(fakeDeps(probe)).updateAmenity(
      staff,
      P,
      AMENITY,
      { eligibility: { blockDefaulters: true } } as never,
      1,
      META,
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(probe.amenity.eligibility.blockDefaulters).toBe(true);
  });
});
