import { createAmenity, defaultPriceTable, type Amenity, type PriceTable } from '@propsquare/domain-bookings';
import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { CatalogueService, type PriceRulesInput } from './catalogue-service';
import type { BookingCharges, BookingsDeps, BookingsTx, BookingsUnitOfWork } from './ports';

/**
 * I6 slice 1 application (AMN-04, OQ-208, BR-ACC-01, NFR-08): a price rule names the receivables charge head of its fee.
 * The head is checked through Receivables' published query (the BookingCharges port, bound in composition to
 * BookingChargeQuery of receivables' public.ts): a head that is not a live head of this property, whatever the reason
 * (missing, deleted, another property, another tenant), is the same 400 on `chargeHeadId`, and nothing is written. The
 * permission check runs first, so a refused caller never reaches the query.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const HEAD = '0195f3a0-0000-7000-8000-0000000000c1';
const FOREIGN_HEAD = '0195f3a0-0000-7000-8000-0000000000c9';
const NOW = new Date('2026-12-01T00:00:00Z');
const META = { requestId: 'r1', ip: null, userAgent: null } as never;

const staff: Actor = {
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: P,
  grants: [{ role: 'PROPERTY_MANAGER', tenantId: TENANT, propertyId: P } satisfies Grant],
};
const consumer: Actor = { ...staff, grants: [{ role: 'CONSUMER', tenantId: TENANT, propertyId: P }] };

const amenityOf = (): Amenity => {
  const r = createAmenity(
    { name: 'Party Hall', category: 'Hall', mode: 'exclusive' },
    { id: AMENITY, tenantId: TENANT, propertyId: P },
  );
  if (!r.ok) throw new Error('fixture');
  return r.value;
};

interface Probe {
  stored: PriceTable | null;
  /** F3: true while a bookings transaction is open; a Receivables call then fails the test. */
  open: boolean;
  headCalls: { tenantId: string; propertyId: string; ids: readonly string[] }[];
  audits: { action: string; before: unknown; after: unknown }[];
  denials: number;
}

function fakeDeps(probe: Probe): BookingsDeps {
  let amenity = amenityOf();
  const uow: BookingsUnitOfWork = {
    async run(_scope, fn) {
      probe.open = true;
      const tx = {
        amenities: {
          get: async (id: string) => (id === AMENITY ? amenity : null),
          update: async (a: Amenity, expected: number) => {
            if (amenity.version !== expected) return false;
            amenity = a;
            return true;
          },
        },
        prices: {
          get: async () => probe.stored,
          replace: async (_id: string, t: PriceTable) => {
            probe.stored = t;
          },
        },
        audit: {
          record: async (e: { action: string; before: unknown; after: unknown }) => {
            probe.audits.push({ action: e.action, before: e.before, after: e.after });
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
  const charges: BookingCharges = {
    price: async () => {
      throw new Error('price is not read by a price-rule write');
    },
    usableChargeHeads: async (tenantId, propertyId, ids) => {
      // F3 (architect M1): no Receivables call inside the bookings write transaction.
      if (probe.open) throw new Error('charges.usableChargeHeads called while a bookings transaction is open');
      probe.headCalls.push({ tenantId, propertyId, ids });
      return new Set(ids.filter((id) => id === HEAD));
    },
  };
  return {
    uow,
    denials: {
      recordDenied: async () => {
        probe.denials += 1;
      },
    },
    clock: { now: () => NOW },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', hasUnits: true }) },
    modules: { isEnabled: async () => true },
    charges,
  } as unknown as BookingsDeps;
}

const newProbe = (): Probe => ({ stored: null, open: false, headCalls: [], audits: [], denials: 0 });

const paid = (over: Partial<PriceRulesInput> = {}): PriceRulesInput => ({
  basis: 'per_slot',
  standardMinor: 150_000n,
  depositMinor: 500_000n,
  weekendMinor: null,
  peak: null,
  chargeHeadId: HEAD,
  ...over,
});

describe('AMN-04 / OQ-208 price rules name a receivables charge head', () => {
  it('AMN-04: a paid rule with a live head of the property is stored with it, checked once, audited with the head', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(staff, P, AMENITY, paid(), 1, META);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.table.chargeHeadId).toBe(HEAD);
      expect(r.value.amenityVersion).toBe(2);
    }
    expect(probe.stored?.chargeHeadId).toBe(HEAD);
    expect(probe.headCalls).toEqual([{ tenantId: TENANT, propertyId: P, ids: [HEAD] }]);
    expect(probe.audits).toHaveLength(1);
    expect(probe.audits[0]?.action).toBe('bookings.amenity-price-rules.set');
    expect(probe.audits[0]?.before).toMatchObject({ chargeHeadId: null });
    expect(probe.audits[0]?.after).toMatchObject({ chargeHeadId: HEAD });
  });

  it('OQ-208: a head that is not a live head of this property is 400 on chargeHeadId and nothing is written', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(staff, P, AMENITY, paid({ chargeHeadId: FOREIGN_HEAD }), 1, META);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('VALIDATION_FAILED');
      expect(r.error.details).toEqual([{ field: 'chargeHeadId', message: 'must name a charge head of this property' }]);
    }
    expect(probe.stored).toBeNull();
    expect(probe.audits).toEqual([]);
    expect(probe.denials).toBe(0);
  });

  it('AMN-04: a free rule carries no head (400) and the query is not called', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(
      staff,
      P,
      AMENITY,
      paid({ basis: 'free', standardMinor: 0n, depositMinor: 0n }),
      1,
      META,
    );
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.error.details).toEqual([{ field: 'chargeHeadId', message: 'a free amenity has no charge head' }]);
    expect(probe.headCalls).toEqual([]);
  });

  it('AMN-04: a free rule without a head is stored as before and never calls the query (I3 behaviour)', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(
      staff,
      P,
      AMENITY,
      paid({ basis: 'free', standardMinor: 0n, depositMinor: 0n, chargeHeadId: null }),
      1,
      META,
    );
    expect(r.ok).toBe(true);
    expect(probe.stored).toMatchObject({ ...defaultPriceTable(), chargeHeadId: null });
    expect(probe.headCalls).toEqual([]);
  });

  it('BR-ACC-01: a consumer is refused before the charge head is looked up', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(consumer, P, AMENITY, paid(), 1, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    expect(probe.headCalls).toEqual([]);
  });

  it("NFR-08: another tenant's property is NOT_FOUND before the head is looked up", async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(
      { ...staff, activeTenantId: '0195f3a0-0000-7000-8000-000000000009' },
      P,
      AMENITY,
      paid(),
      1,
      META,
    );
    expect(r.ok).toBe(false);
    expect(probe.headCalls).toEqual([]);
  });

  it('BR-ACC-01: an amenity outside the property is an audited NOT_FOUND, whatever the body names (the head answer, read before the transaction, never decides it)', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const missing = '0195f3a0-0000-7000-8000-0000000000ff';
    const r = await svc.setPriceRules(staff, P, missing, paid({ chargeHeadId: FOREIGN_HEAD }), 1, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(probe.denials).toBe(1);
    expect(probe.stored).toBeNull();
  });

  it('m10: a stale version is 409 VERSION_CONFLICT whatever the head (404 -> 409 -> 400 ordering)', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(staff, P, AMENITY, paid({ chargeHeadId: FOREIGN_HEAD }), 7, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VERSION_CONFLICT');
    expect(probe.stored).toBeNull();
  });
});

const absent = (over: Partial<PriceRulesInput> = {}): PriceRulesInput => {
  const { chargeHeadId: _omitted, ...rest } = paid(over);
  return rest;
};

describe('AMN-04 / OQ-208 / F1 a paid rule without a charge head is 422 CHARGE_HEAD_REQUIRED', () => {
  it.each([
    ['per_slot', 150_000n],
    ['per_hour', 30_000n],
  ] as const)(
    'AMN-04 / OQ-208 / F1: a paid %s rule with no head is 422 CHARGE_HEAD_REQUIRED and nothing is written',
    async (basis, rate) => {
      for (const input of [
        paid({ basis, standardMinor: rate, chargeHeadId: null }),
        absent({ basis, standardMinor: rate }),
      ]) {
        const probe = newProbe();
        const svc = new CatalogueService(fakeDeps(probe));
        const r = await svc.setPriceRules(staff, P, AMENITY, input, 1, META);
        expect(r.ok).toBe(false);
        if (!r.ok) {
          expect(r.error.code).toBe('CHARGE_HEAD_REQUIRED');
          expect(r.error.details).toEqual([{ field: 'chargeHeadId', message: 'is required for a paid rule' }]);
        }
        expect(probe.stored).toBeNull();
        expect(probe.audits).toEqual([]);
        expect(probe.headCalls).toEqual([]);
      }
    },
  );

  it("AMN-04 / OQ-208 / F1: another property's amenity with a paid headless body is an audited 404, not 422", async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const elsewhere = '0195f3a0-0000-7000-8000-0000000000fe';
    const r = await svc.setPriceRules(staff, P, elsewhere, paid({ chargeHeadId: null }), 1, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(probe.denials).toBe(1);
  });

  it('AMN-04 / OQ-208 / F1: a stale version with a paid headless body stays 409 VERSION_CONFLICT', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(staff, P, AMENITY, paid({ chargeHeadId: null }), 7, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VERSION_CONFLICT');
  });

  it('AMN-04 / OQ-208 / F1: a deposit on a free rule needs no head (OQ-11)', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(
      staff,
      P,
      AMENITY,
      paid({ basis: 'free', standardMinor: 0n, depositMinor: 500_000n, chargeHeadId: null }),
      1,
      META,
    );
    expect(r.ok).toBe(true);
  });
});

describe('AMN-04 / OQ-208 / F2 an absent chargeHeadId keeps the stored head; null clears it', () => {
  const storedPaid = (): PriceTable => ({
    basis: 'per_slot',
    standardMinor: 100_000n,
    depositMinor: 0n,
    weekendMinor: null,
    peak: null,
    currency: 'INR',
    chargeHeadId: HEAD,
  });

  it('AMN-04 / OQ-208 / F2: a paid write without chargeHeadId keeps the stored head (no head lookup) and audits it', async () => {
    const probe = newProbe();
    probe.stored = storedPaid();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(staff, P, AMENITY, absent({ standardMinor: 175_000n }), 1, META);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.table.chargeHeadId).toBe(HEAD);
    expect(probe.stored).toMatchObject({ standardMinor: 175_000n, chargeHeadId: HEAD });
    expect(probe.headCalls).toEqual([]);
    expect(probe.audits[0]?.after).toMatchObject({ chargeHeadId: HEAD, standardMinor: '175000' });
  });

  it('AMN-04 / OQ-208 / F2: an explicit null clears the head, so a paid rule with null is 422 and the stored head stays', async () => {
    const probe = newProbe();
    probe.stored = storedPaid();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(staff, P, AMENITY, paid({ chargeHeadId: null }), 1, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('CHARGE_HEAD_REQUIRED');
    expect(probe.stored?.chargeHeadId).toBe(HEAD);
  });

  it('AMN-04 / OQ-208 / F2: a free write clears the head whether chargeHeadId is absent or null', async () => {
    for (const input of [
      absent({ basis: 'free', standardMinor: 0n, depositMinor: 0n }),
      paid({ basis: 'free', standardMinor: 0n, depositMinor: 0n, chargeHeadId: null }),
    ]) {
      const probe = newProbe();
      probe.stored = storedPaid();
      const svc = new CatalogueService(fakeDeps(probe));
      const r = await svc.setPriceRules(staff, P, AMENITY, input, 1, META);
      expect(r.ok).toBe(true);
      expect(probe.stored?.chargeHeadId).toBeNull();
      expect(probe.audits[0]?.before).toMatchObject({ chargeHeadId: HEAD });
      expect(probe.audits[0]?.after).toMatchObject({ chargeHeadId: null });
    }
  });

  it('AMN-04 / OQ-208 / F2: a paid write without chargeHeadId on a rule that has none is 422 CHARGE_HEAD_REQUIRED', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const r = await svc.setPriceRules(staff, P, AMENITY, absent(), 1, META);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('CHARGE_HEAD_REQUIRED');
  });
});

describe('AMN-04 / OQ-208 / F3 no Receivables call inside the bookings write transaction', () => {
  it('AMN-04 / OQ-208 / F3: the named head is checked once, before the transaction opens (the fake fails otherwise)', async () => {
    const probe = newProbe();
    const svc = new CatalogueService(fakeDeps(probe));
    const ok = await svc.setPriceRules(staff, P, AMENITY, paid(), 1, META);
    expect(ok.ok).toBe(true);
    expect(probe.headCalls).toHaveLength(1);
    const refused = await svc.setPriceRules(staff, P, AMENITY, paid({ chargeHeadId: FOREIGN_HEAD }), 2, META);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error.code).toBe('VALIDATION_FAILED');
    expect(probe.headCalls).toHaveLength(2);
  });
});
