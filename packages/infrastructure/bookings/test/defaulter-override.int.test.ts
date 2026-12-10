import type { Booking } from '@propsquare/domain-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';

const ids = new UuidV7Generator();
const START = new Date('2026-12-14T04:30:00Z');
const END = new Date('2026-12-14T05:30:00Z');

/**
 * I6 slice 7 over PostgreSQL (BR-BKG-06, OQ-219, migration 0092's `defaulter_override_reason`, NFR-08). A staff booking created
 * over the defaulter block stores its override reason and reads it back; a booking without one stores NULL and reads back without
 * the key; the 0092 check refuses an empty or over-long reason whatever the application sends; another tenant reads nothing.
 * Synthetic.
 */
let db: TestDb;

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
     VALUES ($1,$2,$3,$4,'Hall',1,'active','exclusive','auto_confirm',60,0,'{}'::jsonb,'{}'::jsonb,1)`,
    [amenity, tenant, property, `Hall ${amenity}`],
  );
  return amenity;
}

function freeBooking(tenantId: string, propertyId: string, amenityId: string, reason?: string): Booking {
  return {
    id: ids.next(),
    tenantId,
    propertyId,
    amenityId,
    unitId: ids.next(),
    memberId: ids.next(),
    startsAt: START,
    endsAt: END,
    blockedUntil: END,
    headCount: 1,
    exclusive: true,
    status: 'confirmed',
    holdExpiresAt: null,
    feeMinor: 0n,
    taxMinor: 0n,
    depositMinor: 0n,
    refundMinor: 0n,
    currency: 'INR',
    termsHash: 'c'.repeat(64),
    canonicalTerms: '{"v":1}',
    amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
    cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
    createdByKind: 'staff',
    decisionReason: null,
    cancelInitiator: null,
    cancelReason: null,
    version: 1,
    ...(reason !== undefined ? { defaulterOverrideReason: reason } : {}),
  };
}

const inTx = <T>(tenantId: string, propertyId: string, fn: (r: DrizzleBookingRepository) => Promise<T>) =>
  withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) =>
    fn(new DrizzleBookingRepository(tx.db, tenantId, propertyId, null, ids)),
  );

const stored = async (id: string) =>
  (
    await db.superPool.query<{ reason: string | null }>(
      `SELECT defaulter_override_reason AS reason FROM bookings.booking WHERE id = $1`,
      [id],
    )
  ).rows[0]?.reason;

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { code?: string; cause?: { code?: string } };
    return x.code ?? x.cause?.code ?? 'unknown';
  }
};

describe('BR-BKG-06 / OQ-219 the override reason is stored on the booking (0092 column)', () => {
  it('OQ-219: a staff override reason is stored and read back', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    const b = freeBooking(tenant, property, amenity, 'Dues cleared at the desk');
    await inTx(tenant, property, (r) => r.insert(b));
    expect(await stored(b.id)).toBe('Dues cleared at the desk');
    const read = await inTx(tenant, property, (r) => r.get(b.id));
    expect(read?.defaulterOverrideReason).toBe('Dues cleared at the desk');
  });

  it('OQ-219: a booking without an override stores NULL and reads back without the key', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    const b = freeBooking(tenant, property, amenity);
    await inTx(tenant, property, (r) => r.insert(b));
    expect(await stored(b.id)).toBeNull();
    const read = await inTx(tenant, property, (r) => r.get(b.id));
    expect(read).not.toBeNull();
    expect('defaulterOverrideReason' in read!).toBe(false);
  });

  it('OQ-219 / 0092: the column refuses an empty or a 301-character reason (check violation 23514)', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    for (const reason of ['', 'r'.repeat(301)]) {
      const b = { ...freeBooking(tenant, property, amenity), defaulterOverrideReason: reason } as Booking;
      expect(await codeOf(inTx(tenant, property, (r) => r.insert(b)))).toBe('23514');
    }
  });

  it('NFR-08: another tenant does not read the booking or its reason', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    const b = freeBooking(tenant, property, amenity, 'Synthetic override');
    await inTx(tenant, property, (r) => r.insert(b));
    expect(await inTx(ids.next(), property, (r) => r.get(b.id))).toBeNull();
  });
});

describe('F8 / OQ-219 / migration 0107 the override reason is fixed once the booking is written', () => {
  const update = (tenant: string, property: string, sql: string, params: unknown[]) =>
    codeOf(
      withTenantTransaction(db.appPool, { tenantId: tenant, propertyId: property }, (tx) =>
        tx.client.query(sql, params),
      ),
    );

  it('0107: changing, clearing or adding an override reason after insert is refused (check violation 23514) for the runtime role', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    const withReason = freeBooking(tenant, property, amenity, 'Dues cleared at the desk');
    const without = freeBooking(tenant, property, amenity);
    const later = {
      ...without,
      startsAt: new Date(END.getTime() + 3_600_000),
      endsAt: new Date(END.getTime() + 7_200_000),
    };
    const laterBlocked = { ...later, blockedUntil: later.endsAt };
    await inTx(tenant, property, (r) => r.insert(withReason));
    await inTx(tenant, property, (r) => r.insert(laterBlocked));
    const set = `UPDATE bookings.booking SET defaulter_override_reason = $2 WHERE id = $1`;
    expect(await update(tenant, property, set, [withReason.id, 'Changed later'])).toBe('23514');
    expect(await update(tenant, property, set, [withReason.id, null])).toBe('23514');
    expect(await update(tenant, property, set, [laterBlocked.id, 'Added later'])).toBe('23514');
    expect(await stored(withReason.id)).toBe('Dues cleared at the desk');
    expect(await stored(laterBlocked.id)).toBeNull();
  });

  it('0107: the other writable columns still change (updated_at, version), and the earlier guard still holds (member fixed)', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    const b = freeBooking(tenant, property, amenity, 'Synthetic override');
    await inTx(tenant, property, (r) => r.insert(b));
    expect(
      await update(
        tenant,
        property,
        `UPDATE bookings.booking SET updated_at = now(), version = version + 1 WHERE id = $1`,
        [b.id],
      ),
    ).toBeNull();
    expect(
      await update(tenant, property, `UPDATE bookings.booking SET member_id = $2 WHERE id = $1`, [b.id, ids.next()]),
    ).toBe('23514');
    expect(await stored(b.id)).toBe('Synthetic override');
  });
});
