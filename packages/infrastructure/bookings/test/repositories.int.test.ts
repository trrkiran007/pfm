import type { Booking } from '@propsquare/domain-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleAmenityRepository, DrizzleBookingRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';

/** Booking repository against the migrated database as ps_app (RLS enforced). */
let db: TestDb;
const ids = new UuidV7Generator();
const START = new Date('2026-12-01T04:30:00Z');
const END = new Date('2026-12-01T05:30:00Z');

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

function heldBooking(tenantId: string, propertyId: string, amenityId: string, holdExpiresAt: Date | null): Booking {
  return {
    id: ids.next(),
    tenantId,
    propertyId,
    amenityId,
    unitId: null,
    memberId: ids.next(),
    startsAt: START,
    endsAt: END,
    blockedUntil: END,
    headCount: 1,
    exclusive: true,
    status: 'held',
    holdExpiresAt,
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
    createdByKind: 'consumer',
    decisionReason: null,
    cancelInitiator: null,
    cancelReason: null,
    version: 1,
  };
}

describe('BKG-04 booking repository persists the hold expiry', () => {
  it('BKG-04 (m6): Given a held booking with a hold expiry, When inserted, Then the expiry is stored and read back', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const amenityId = await seedAmenity(tenantId, propertyId);
    const expiry = new Date('2026-11-30T04:40:00Z');
    const booking = heldBooking(tenantId, propertyId, amenityId, expiry);

    await withTenantTransaction(db.appPool, { tenantId, propertyId }, async (tx) => {
      const repo = new DrizzleBookingRepository(tx.db, tenantId, propertyId, null, ids);
      await repo.insert(booking);
    });
    const stored = await withTenantTransaction(db.appPool, { tenantId, propertyId }, async (tx) =>
      new DrizzleBookingRepository(tx.db, tenantId, propertyId, null, ids).get(booking.id),
    );
    expect(stored?.holdExpiresAt?.toISOString()).toBe(expiry.toISOString());
  });
});

describe('R25 m1 batched booking and amenity reads (notice display)', () => {
  it('R25 m1: getMany answers the bookings and amenities of the given ids in one read each; unknown ids and other tenants are absent', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const amenityId = await seedAmenity(tenantId, propertyId);
    const hold = new Date('2026-11-30T04:40:00Z');
    const a = heldBooking(tenantId, propertyId, amenityId, hold);
    const b = {
      ...heldBooking(tenantId, propertyId, amenityId, hold),
      startsAt: END,
      endsAt: new Date(END.getTime() + 3_600_000),
      blockedUntil: new Date(END.getTime() + 3_600_000),
    };
    await withTenantTransaction(db.appPool, { tenantId, propertyId }, async (tx) => {
      const repo = new DrizzleBookingRepository(tx.db, tenantId, propertyId, null, ids);
      await repo.insert(a);
      await repo.insert(b);
    });
    const got = await withTenantTransaction(db.appPool, { tenantId, propertyId }, async (tx) => ({
      bookings: await new DrizzleBookingRepository(tx.db, tenantId, propertyId, null, ids).getMany([
        a.id,
        b.id,
        ids.next(),
      ]),
      amenities: await new DrizzleAmenityRepository(tx.db, tenantId, propertyId, null).getMany([amenityId, ids.next()]),
    }));
    expect(got.bookings.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
    expect(got.amenities.map((x) => x.id)).toEqual([amenityId]);
    const other = ids.next();
    const foreign = await withTenantTransaction(db.appPool, { tenantId: other, propertyId }, async (tx) =>
      new DrizzleBookingRepository(tx.db, other, propertyId, null, ids).getMany([a.id]),
    );
    expect(foreign).toEqual([]);
  });
});
