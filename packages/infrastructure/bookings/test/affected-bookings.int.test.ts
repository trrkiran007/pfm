import type { Booking, BookingState } from '@propsquare/domain-bookings';
import { bookingsAffectedByBlackout } from '@propsquare/domain-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';

/** OQ-53 affected-bookings query against the migrated database as ps_app (RLS enforced). */
let db: TestDb;
const ids = new UuidV7Generator();
const NOW = new Date('2026-12-01T00:00:00Z');
const BLACKOUT_FROM = new Date('2026-12-10T11:00:00Z');
const BLACKOUT_TO = new Date('2026-12-10T12:00:00Z');
const at = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00Z`);

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

async function seedAmenity(tenant: string, property: string): Promise<string> {
  const amenity = ids.next();
  await db.superPool.query(
    `INSERT INTO bookings.amenity (id, tenant_id, property_id, name, category, capacity, status, mode, approval_mode,
                                   slot_minutes, buffer_minutes, eligibility, limits, version)
     VALUES ($1,$2,$3,$4,'Court',1,'active','exclusive','auto_confirm',60,0,'{}'::jsonb,'{}'::jsonb,1)`,
    [amenity, tenant, property, `Court ${amenity}`],
  );
  return amenity;
}

interface Spec {
  status: BookingState;
  startsAt: Date;
  endsAt: Date;
  blockedUntil?: Date;
  holdExpiresAt?: Date | null;
  exclusive?: boolean;
  headCount?: number;
}

function bookingOf(tenantId: string, propertyId: string, amenityId: string, s: Spec): Booking {
  return {
    id: ids.next(),
    tenantId,
    propertyId,
    amenityId,
    unitId: null,
    memberId: ids.next(),
    startsAt: s.startsAt,
    endsAt: s.endsAt,
    blockedUntil: s.blockedUntil ?? s.endsAt,
    headCount: s.headCount ?? 1,
    exclusive: s.exclusive ?? true,
    status: s.status,
    holdExpiresAt: s.status === 'held' ? (s.holdExpiresAt ?? null) : null,
    feeMinor: 0n,
    taxMinor: 0n,
    depositMinor: 0n,
    refundMinor: 0n,
    currency: 'INR',
    termsHash: 'a'.repeat(64),
    canonicalTerms: 'terms',
    amenitySnapshot: {
      mode: 'exclusive',
      slotMinutes: 60,
      bufferMinutes: 0,
      approvalMode: 'auto_confirm',
    } as Booking['amenitySnapshot'],
    cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }] as Booking['cancellationTiers'],
    createdByKind: 'staff',
    decisionReason: null,
    cancelInitiator: null,
    cancelReason: null,
    version: 1,
  };
}

async function insertAll(tenant: string, property: string, amenity: string, specs: Spec[]): Promise<Booking[]> {
  const rows = specs.map((s) => bookingOf(tenant, property, amenity, s));
  await withTenantTransaction(db.appPool, { tenantId: tenant, propertyId: property }, async (tx) => {
    const repo = new DrizzleBookingRepository(tx.db, tenant, property, null, ids);
    for (const b of rows) await repo.insert(b);
  });
  return rows;
}

async function affected(tenant: string, property: string, amenity: string, limit = 100, cursor?: string) {
  return withTenantTransaction(db.appPool, { tenantId: tenant, propertyId: property }, (tx) =>
    new DrizzleBookingRepository(tx.db, tenant, property, null, ids).affectedByBlackout(
      { amenityId: amenity, from: BLACKOUT_FROM, to: BLACKOUT_TO, now: NOW },
      { limit, ...(cursor ? { cursor } : {}) },
    ),
  );
}

describe('OQ-53 bookings affected by a blackout (database)', () => {
  it('OQ-53: confirmed, checked-in, pending approval and unexpired held bookings that overlap are listed', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const cases: Spec[] = [
      { status: 'confirmed', startsAt: at('11:30'), endsAt: at('12:30') },
      { status: 'checked_in', startsAt: at('10:30'), endsAt: at('11:30') },
      { status: 'pending_approval', startsAt: at('11:10'), endsAt: at('11:50') },
      { status: 'held', startsAt: at('11:20'), endsAt: at('11:40'), holdExpiresAt: new Date('2026-12-01T00:10:00Z') },
    ];
    for (const spec of cases) {
      const amenity = await seedAmenity(tenant, property);
      const [b] = await insertAll(tenant, property, amenity, [spec]);
      const page = await affected(tenant, property, amenity);
      expect(page.items.map((x) => [x.id, x.status])).toEqual([[b!.id, spec.status]]);
    }
  });

  it('OQ-53: cancelled, completed, no-show, rejected, expired and lapsed-hold bookings are not listed', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const specs: Spec[] = [
      { status: 'cancelled', startsAt: at('11:30'), endsAt: at('12:30') },
      { status: 'completed', startsAt: at('11:30'), endsAt: at('12:30') },
      { status: 'no_show', startsAt: at('11:30'), endsAt: at('12:30') },
      { status: 'rejected', startsAt: at('11:30'), endsAt: at('12:30') },
      { status: 'expired', startsAt: at('11:30'), endsAt: at('12:30') },
      { status: 'held', startsAt: at('11:30'), endsAt: at('12:30'), holdExpiresAt: new Date('2026-11-30T23:50:00Z') },
    ];
    for (const spec of specs) {
      const amenity = await seedAmenity(tenant, property);
      await insertAll(tenant, property, amenity, [spec]);
      const page = await affected(tenant, property, amenity);
      expect(page.items, spec.status).toEqual([]);
    }
  });

  it('OQ-53: half-open edges and buffer exclusion agree with the domain predicate', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const specs: Spec[] = [
      // Ends exactly when the blackout starts: not affected.
      { status: 'confirmed', startsAt: at('10:00'), endsAt: at('11:00') },
      // Own time ends before the blackout; the buffer runs into it: not affected (OQ-49).
      { status: 'confirmed', startsAt: at('09:00'), endsAt: at('10:30'), blockedUntil: at('11:15') },
      // Starts exactly when the blackout ends: not affected.
      { status: 'confirmed', startsAt: at('12:00'), endsAt: at('13:00') },
      // One minute of overlap at the tail: affected.
      { status: 'confirmed', startsAt: at('11:59'), endsAt: at('12:30') },
    ];
    const amenities: { amenity: string; spec: Spec }[] = [];
    for (const spec of specs) amenities.push({ amenity: await seedAmenity(tenant, property), spec });
    const rows: Booking[] = [];
    for (const { amenity, spec } of amenities) rows.push(...(await insertAll(tenant, property, amenity, [spec])));
    for (const { amenity } of amenities) {
      const page = await affected(tenant, property, amenity);
      const onAmenity = rows.filter((r) => r.amenityId === amenity);
      const domain = bookingsAffectedByBlackout(
        onAmenity,
        { id: ids.next(), startsAt: BLACKOUT_FROM, endsAt: BLACKOUT_TO, reason: 'x', closure: false },
        NOW,
      );
      expect(page.items.map((x) => x.id)).toEqual(domain.map((x) => x.id));
    }
    const tail = amenities[3]!;
    expect((await affected(tenant, property, tail.amenity)).items).toHaveLength(1);
  });

  it('OQ-53: several affected bookings page by start then id, each returned once', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    // Non-exclusive bookings may overlap each other; all three overlap the blackout.
    const inserted = await insertAll(tenant, property, amenity, [
      { status: 'confirmed', startsAt: at('11:20'), endsAt: at('11:50'), exclusive: false },
      { status: 'confirmed', startsAt: at('11:05'), endsAt: at('11:40'), exclusive: false },
      { status: 'confirmed', startsAt: at('11:30'), endsAt: at('12:30'), exclusive: false },
    ]);
    const first = await affected(tenant, property, amenity, 2);
    expect(first.items.map((x) => x.startsAt.toISOString())).toEqual([
      at('11:05').toISOString(),
      at('11:20').toISOString(),
    ]);
    expect(first.nextCursor).not.toBeNull();
    const second = await affected(tenant, property, amenity, 2, first.nextCursor ?? undefined);
    expect(second.items.map((x) => x.startsAt.toISOString())).toEqual([at('11:30').toISOString()]);
    expect(second.nextCursor).toBeNull();
    const seen = [...first.items, ...second.items].map((x) => x.id).sort();
    expect(seen).toEqual(inserted.map((x) => x.id).sort());
  });

  it('OQ-53: listing changes no booking row (status and version unchanged)', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    const [b] = await insertAll(tenant, property, amenity, [
      { status: 'confirmed', startsAt: at('11:30'), endsAt: at('12:30') },
    ]);
    const before = await db.superPool.query('SELECT status, version, updated_at FROM bookings.booking WHERE id = $1', [
      b!.id,
    ]);
    await affected(tenant, property, amenity);
    const after = await db.superPool.query('SELECT status, version, updated_at FROM bookings.booking WHERE id = $1', [
      b!.id,
    ]);
    expect(after.rows).toEqual(before.rows);
  });

  it('OQ-53 (NFR-08): another tenant sees no affected bookings of this amenity', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    await insertAll(tenant, property, amenity, [{ status: 'confirmed', startsAt: at('11:30'), endsAt: at('12:30') }]);
    const other = ids.next();
    const page = await withTenantTransaction(db.appPool, { tenantId: other, propertyId: property }, (tx) =>
      new DrizzleBookingRepository(tx.db, other, property, null, ids).affectedByBlackout(
        { amenityId: amenity, from: BLACKOUT_FROM, to: BLACKOUT_TO, now: NOW },
        { limit: 100 },
      ),
    );
    expect(page.items).toEqual([]);
  });
});
