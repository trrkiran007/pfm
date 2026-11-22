import {
  createBooking,
  DEFAULT_CANCELLATION_TIERS,
  type Blackout,
  type Booking,
  type NewBookingInput,
} from '@propsquare/domain-bookings';
import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BlackoutImpactService } from './blackout-impact';
import type { BookingsDeps, BookingsTx, BookingsUnitOfWork } from './ports';

const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const OTHER_TENANT = '0195f3a0-0000-7000-8000-000000000009';
const P = '0195f3a0-0000-7000-8000-000000000002';
const AMENITY = '0195f3a0-0000-7000-8000-000000000003';
const OTHER_AMENITY = '0195f3a0-0000-7000-8000-000000000004';
const BLACKOUT = '0195f3a0-0000-7000-8000-000000000005';
const MEMBER = '0195f3a0-0000-7000-8000-000000000006';
const NOW = new Date('2026-12-01T00:00:00Z');
const BLACKOUT_START = new Date('2026-12-10T11:00:00Z');
const BLACKOUT_END = new Date('2026-12-10T12:00:00Z');

const blackout: Blackout & { amenityId: string } = {
  id: BLACKOUT,
  amenityId: AMENITY,
  startsAt: BLACKOUT_START,
  endsAt: BLACKOUT_END,
  reason: 'Pool cleaning',
  closure: false,
};

function bookingFixture(id: string, over: Partial<NewBookingInput> = {}): Booking {
  const input: NewBookingInput = {
    id,
    tenantId: TENANT,
    propertyId: P,
    amenityId: AMENITY,
    unitId: null,
    memberId: MEMBER,
    startsAt: new Date('2026-12-10T10:00:00Z'),
    endsAt: new Date('2026-12-10T11:30:00Z'),
    blockedUntil: new Date('2026-12-10T11:30:00Z'),
    headCount: 1,
    exclusive: true,
    approvalMode: 'auto_confirm',
    feeMinor: 0n,
    taxMinor: 0n,
    depositMinor: 0n,
    currency: 'INR',
    termsHash: 'a'.repeat(64),
    canonicalTerms: 'terms',
    cancellationTiers: DEFAULT_CANCELLATION_TIERS,
    amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
    createdByKind: 'staff',
    ...over,
  };
  const r = createBooking(input);
  if (!r.ok) throw new Error('fixture');
  return r.value;
}

const staff: Actor = {
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: P,
  grants: [{ role: 'PROPERTY_MANAGER', tenantId: TENANT, propertyId: P } satisfies Grant],
};

const consumer: Actor = { ...staff, grants: [{ role: 'CONSUMER', tenantId: TENANT, propertyId: P }] };

interface Probe {
  affectedCalls: { amenityId: string; from: Date; to: Date; now: Date; limit: number; cursor?: string | undefined }[];
  denials: { type: string; id: string; txOpen: boolean }[];
  txOpen: boolean;
}

/**
 * In-memory stand-in for the bookings unit of work. Only the ports the impact list reads are provided; every other
 * repository is absent on purpose, so a call to one fails the test.
 */
function fakeDeps(store: { bookings: Booking[]; blackouts: (Blackout & { amenityId: string })[] }, probe: Probe) {
  const uow: BookingsUnitOfWork = {
    async run(scope, fn) {
      probe.txOpen = true;
      try {
        expect(scope.tenantId).toBe(TENANT);
        const tx = {
          amenities: { get: async (id: string) => (id === AMENITY ? { id } : null) },
          blackouts: {
            get: async (id: string) => store.blackouts.find((b) => b.id === id) ?? null,
          },
          bookings: {
            affectedByBlackout: async (
              input: { amenityId: string; from: Date; to: Date; now: Date },
              page: { limit: number; cursor?: string | undefined },
            ) => {
              probe.affectedCalls.push({ ...input, limit: page.limit, cursor: page.cursor });
              const items = store.bookings.filter((b) => b.amenityId === input.amenityId);
              return { items, nextCursor: page.cursor ? null : 'next-1' };
            },
          },
        } as unknown as BookingsTx;
        return await fn(tx);
      } finally {
        probe.txOpen = false;
      }
    },
    storedIdempotency: async () => null,
  };
  const deps = {
    uow,
    denials: {
      recordDenied: async (input: { target: { entityType: string; entityId?: string | null } }) => {
        probe.denials.push({
          type: input.target.entityType,
          id: input.target.entityId ?? '',
          txOpen: probe.txOpen,
        });
      },
    },
    clock: { now: () => NOW },
    properties: { find: async () => ({ timezone: 'Asia/Kolkata', hasUnits: false }) },
    modules: { isEnabled: async () => true },
  } as unknown as BookingsDeps;
  return deps;
}

const newProbe = (): Probe => ({ affectedCalls: [], denials: [], txOpen: false });

describe('OQ-53 staff list of bookings affected by a blackout', () => {
  it('OQ-53: staff get the affected bookings of the blackout, read with its period, the clock and the page request', async () => {
    const probe = newProbe();
    const store = { bookings: [bookingFixture('0195f3a0-0000-7000-8000-000000000011')], blackouts: [blackout] };
    const svc = new BlackoutImpactService(fakeDeps(store, probe));
    const r = await svc.list(staff, P, AMENITY, BLACKOUT, { limit: 25 }, { requestId: 'r1' } as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.items.map((b) => b.id)).toEqual(['0195f3a0-0000-7000-8000-000000000011']);
      expect(r.value.nextCursor).toBe('next-1');
    }
    expect(probe.affectedCalls).toEqual([
      { amenityId: AMENITY, from: BLACKOUT_START, to: BLACKOUT_END, now: NOW, limit: 25, cursor: undefined },
    ]);
  });

  it('OQ-53: the cursor of the next page is passed through unchanged', async () => {
    const probe = newProbe();
    const store = { bookings: [], blackouts: [blackout] };
    const svc = new BlackoutImpactService(fakeDeps(store, probe));
    const r = await svc.list(staff, P, AMENITY, BLACKOUT, { limit: 10, cursor: 'abc' }, { requestId: 'r2' } as never);
    expect(r.ok).toBe(true);
    expect(probe.affectedCalls[0]?.cursor).toBe('abc');
    expect(probe.affectedCalls[0]?.limit).toBe(10);
  });

  it('OQ-53: an empty result is an empty page, not an error', async () => {
    const probe = newProbe();
    const svc = new BlackoutImpactService(fakeDeps({ bookings: [], blackouts: [blackout] }, probe));
    const r = await svc.list(staff, P, AMENITY, BLACKOUT, { limit: 25 }, { requestId: 'r3' } as never);
    expect(r.ok && r.value.items).toEqual([]);
  });

  it('OQ-53: a consumer is refused and the blackout is not read', async () => {
    const probe = newProbe();
    const svc = new BlackoutImpactService(fakeDeps({ bookings: [], blackouts: [blackout] }, probe));
    const r = await svc.list(consumer, P, AMENITY, BLACKOUT, { limit: 25 }, { requestId: 'r4' } as never);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('FORBIDDEN');
    expect(probe.affectedCalls).toEqual([]);
  });

  it('OQ-53: a blackout of another amenity is an audited NOT_FOUND, written after the transaction closes', async () => {
    const probe = newProbe();
    const svc = new BlackoutImpactService(
      fakeDeps({ bookings: [], blackouts: [{ ...blackout, amenityId: OTHER_AMENITY }] }, probe),
    );
    const r = await svc.list(staff, P, AMENITY, BLACKOUT, { limit: 25 }, { requestId: 'r5' } as never);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(probe.denials).toEqual([{ type: 'amenity_blackout', id: BLACKOUT, txOpen: false }]);
  });

  it('OQ-53: an unknown blackout is an audited NOT_FOUND', async () => {
    const probe = newProbe();
    const svc = new BlackoutImpactService(fakeDeps({ bookings: [], blackouts: [] }, probe));
    const r = await svc.list(staff, P, AMENITY, BLACKOUT, { limit: 25 }, { requestId: 'r6' } as never);
    expect(r.ok).toBe(false);
    expect(probe.denials).toHaveLength(1);
    expect(probe.affectedCalls).toEqual([]);
  });

  it('OQ-53: another tenant\'s property is an audited NOT_FOUND from authorisation, before any read', async () => {
    const probe = newProbe();
    const svc = new BlackoutImpactService(fakeDeps({ bookings: [], blackouts: [blackout] }, probe));
    const foreign: Actor = { ...staff, activeTenantId: OTHER_TENANT };
    const r = await svc.list(foreign, P, AMENITY, BLACKOUT, { limit: 25 }, { requestId: 'r7' } as never);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('NOT_FOUND');
    expect(probe.affectedCalls).toEqual([]);
  });
});
