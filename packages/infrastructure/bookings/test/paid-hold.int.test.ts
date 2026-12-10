import type { Booking, BookingChargeSnapshot } from '@propsquare/domain-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 3 over PostgreSQL (migration 0092; BKG-04, BR-BKG-08, BR-MNY-01, BR-MNY-03, OQ-229, OQ-235, NFR-08). A paid hold
 * stores its payment option and the charge snapshot the quote priced (charge head, tax rate, HSN/SAC, line description,
 * round-off setting and amount, total, collecting entity, priced day) next to the I3 fee, tax and deposit, and reads them back
 * through the repository as ps_app under RLS. The database guards them: the money and snapshot columns never change after
 * insert (for every role, ps_app included), a payment option needs its collecting entity, total = fee + tax + deposit +
 * round-off, a round-off is at most 50 paise either way. Status changes (expiry, cancellation) still write. RLS stays enabled
 * and forced. Synthetic values only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const START = new Date('2026-12-14T04:30:00Z');
const END = new Date('2026-12-14T05:30:00Z');
const NOW = new Date('2026-12-01T04:30:00Z');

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

const charge = (): BookingChargeSnapshot => ({
  chargeHeadId: ids.next(),
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: ids.next(),
  feeMinor: 100_050n,
  taxMinor: 18_009n,
  depositMinor: 500_000n,
  roundOffMinor: 41n,
  totalMinor: 618_100n,
});

function paidHold(tenantId: string, propertyId: string, amenityId: string): Booking {
  const c = charge();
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
    status: 'held',
    holdExpiresAt: new Date(NOW.getTime() + 10 * 60_000),
    feeMinor: c.feeMinor,
    taxMinor: c.taxMinor,
    depositMinor: c.depositMinor,
    refundMinor: 0n,
    currency: 'INR',
    termsHash: 'b'.repeat(64),
    canonicalTerms: '{"v":2}',
    amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
    cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
    createdByKind: 'consumer',
    decisionReason: null,
    cancelInitiator: null,
    cancelReason: null,
    version: 1,
    paymentOption: 'online',
    charge: c,
    pricedOn: '2026-12-01',
  };
}

const repoIn = <T>(tenantId: string, propertyId: string, fn: (r: DrizzleBookingRepository) => Promise<T>) =>
  withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) =>
    fn(new DrizzleBookingRepository(tx.db, tenantId, propertyId, null, ids)),
  );

async function storedHold() {
  const tenantId = ids.next();
  const propertyId = ids.next();
  const amenityId = await seedAmenity(tenantId, propertyId);
  const booking = paidHold(tenantId, propertyId, amenityId);
  await repoIn(tenantId, propertyId, (r) => r.insert(booking));
  return { tenantId, propertyId, amenityId, booking };
}

/** An UPDATE as ps_app (RLS on, the runtime role) of one booking; resolves to the error code, or null when it wrote. */
async function updateAsApp(
  tenantId: string,
  propertyId: string,
  bookingId: string,
  set: string,
): Promise<string | null> {
  try {
    await withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) =>
      tx.client.query(`UPDATE bookings.booking SET ${set} WHERE id = $1`, [bookingId]),
    );
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? 'unknown';
  }
}

describe('BKG-04 / OQ-229 / OQ-235 a paid hold stores the charge snapshot (migration 0092)', () => {
  it('BR-BKG-08 / OQ-229: the repository writes and reads back the payment option, the snapshot and the priced day as ps_app', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const read = await repoIn(tenantId, propertyId, (r) => r.get(booking.id));
    expect(read).toMatchObject({
      status: 'held',
      paymentOption: 'online',
      charge: booking.charge,
      pricedOn: '2026-12-01',
      feeMinor: 100_050n,
      taxMinor: 18_009n,
      depositMinor: 500_000n,
    });
    expect(read?.holdExpiresAt?.toISOString()).toBe(booking.holdExpiresAt!.toISOString());
    const [row] = (
      await db.superPool.query(
        `SELECT payment_option, charge_head_id, tax_rate_bp, hsn_sac, line_description, round_off_enabled,
                collecting_entity_id, round_off_minor::text AS round_off, total_minor::text AS total, priced_on::text AS priced_on
           FROM bookings.booking WHERE id = $1`,
        [booking.id],
      )
    ).rows;
    expect(row).toEqual({
      payment_option: 'online',
      charge_head_id: booking.charge!.chargeHeadId,
      tax_rate_bp: 1800,
      hsn_sac: '999652',
      line_description: 'Amenity booking',
      round_off_enabled: true,
      collecting_entity_id: booking.charge!.collectingEntityId,
      round_off: '41',
      total: '618100',
      priced_on: '2026-12-01',
    });
  });

  it('BKG-03: a free booking stores no option or snapshot (total = fee + tax + deposit, round-off 0) and reads back without them', async () => {
    const tenantId = ids.next();
    const propertyId = ids.next();
    const amenityId = await seedAmenity(tenantId, propertyId);
    const { paymentOption: _o, charge: _c, pricedOn: _p, ...rest } = paidHold(tenantId, propertyId, amenityId);
    const free: Booking = {
      ...rest,
      status: 'confirmed',
      holdExpiresAt: null,
      feeMinor: 0n,
      taxMinor: 0n,
      depositMinor: 0n,
    };
    await repoIn(tenantId, propertyId, (r) => r.insert(free));
    const read = await repoIn(tenantId, propertyId, (r) => r.get(free.id));
    expect(read?.paymentOption ?? null).toBeNull();
    expect(read?.charge ?? null).toBeNull();
    const [row] = (
      await db.superPool.query(
        `SELECT payment_option, collecting_entity_id, round_off_minor::text AS r, total_minor::text AS t
           FROM bookings.booking WHERE id = $1`,
        [free.id],
      )
    ).rows;
    expect(row).toEqual({ payment_option: null, collecting_entity_id: null, r: '0', t: '0' });
  });

  it.each([
    ['fee_minor', 'fee_minor = fee_minor + 1'],
    ['tax_minor', 'tax_minor = tax_minor + 1'],
    ['deposit_minor', 'deposit_minor = deposit_minor + 1'],
    ['round_off_minor', 'round_off_minor = 0'],
    ['total_minor', 'total_minor = total_minor + 1'],
    ['payment_option', "payment_option = 'offline'"],
    ['charge_head_id', 'charge_head_id = NULL'],
    ['tax_rate_bp', 'tax_rate_bp = 500'],
    ['hsn_sac', "hsn_sac = '999999'"],
    ['line_description', "line_description = 'Renamed'"],
    ['round_off_enabled', 'round_off_enabled = false'],
    ['collecting_entity_id', 'collecting_entity_id = tenant_id'],
    ['priced_on', "priced_on = '2026-12-02'"],
  ])('BR-MNY-03 / OQ-229: ps_app cannot change %s of a stored booking (the guard refuses it)', async (_column, set) => {
    const { tenantId, propertyId, booking } = await storedHold();
    expect(await updateAsApp(tenantId, propertyId, booking.id, set)).toBe('23514');
  });

  it('BR-MNY-03: not even the owner can change a snapshot column (the guard is a trigger, not a grant)', async () => {
    const { booking } = await storedHold();
    await expect(
      db.superPool.query(`UPDATE bookings.booking SET tax_rate_bp = 0 WHERE id = $1`, [booking.id]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('BKG-04: status changes still write (the hold expires, and a held booking may be cancelled) with the snapshot unchanged', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const expired = await repoIn(tenantId, propertyId, (r) =>
      r.expireStaleHolds(booking.amenityId, new Date('2027-01-01T00:00:00Z')),
    );
    expect(expired.map((b) => [b.id, b.status])).toEqual([[booking.id, 'expired']]);
    expect(expired[0]?.charge).toEqual(booking.charge);
    const other = await storedHold();
    const cancelled = {
      ...other.booking,
      status: 'cancelled' as const,
      version: 2,
      cancelInitiator: 'consumer' as const,
    };
    expect(await repoIn(other.tenantId, other.propertyId, (r) => r.update(cancelled, 1, NOW))).toBe(true);
  });

  it('OQ-235: a payment option needs its collecting entity, total and priced day (check constraint)', async () => {
    const { booking } = await storedHold();
    const insert = (over: string) =>
      db.superPool.query(
        `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                       head_count, exclusive, status, hold_expires_at, created_by_kind, version, fee_minor,
                                       charge_head_id, line_description,
                                       payment_option, collecting_entity_id, total_minor, priced_on, round_off_minor,
                                       tax_rate_bp, round_off_enabled)
         SELECT $1, tenant_id, property_id, amenity_id, member_id, starts_at + interval '1 day', ends_at + interval '1 day',
                tstzrange(starts_at + interval '1 day', ends_at + interval '1 day', '[)'), 1, true, 'held',
                hold_expires_at, 'consumer', 1, 1000, tenant_id, 'Amenity booking', ${over}
           FROM bookings.booking WHERE id = $2`,
        [ids.next(), booking.id],
      );
    await expect(insert(`'online', NULL, 1000, '2026-12-01', 0, 0, false`)).rejects.toMatchObject({ code: '23514' });
    await expect(insert(`'online', tenant_id, NULL, '2026-12-01', 0, 0, false`)).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert(`'online', tenant_id, 1000, NULL, 0, 0, false`)).rejects.toMatchObject({ code: '23514' });
    await expect(insert(`'cheque', tenant_id, 1000, '2026-12-01', 0, 0, false`)).rejects.toMatchObject({
      code: '23514',
    });
    await expect(insert(`'online', tenant_id, 1000, '2026-12-01', 0, 0, false`)).resolves.toBeDefined();
  });

  it('BR-MNY-02: total = fee + tax + deposit + round-off, and a round-off is at most 50 paise either way (check constraints)', async () => {
    const { booking } = await storedHold();
    // I6 slice 3 fix F7 (0093): a round-off belongs to a paid row with round-off on (a row without an option has none), so
    // the cases are a paid snapshot: 1.00 + 0.18 + 10.32 = 11.50, half-up +50 to 12.00.
    const insert = (total: number, roundOff: number) =>
      db.superPool.query(
        `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                       head_count, exclusive, status, created_by_kind, version, fee_minor, tax_minor,
                                       deposit_minor, total_minor, round_off_minor, payment_option, collecting_entity_id,
                                       priced_on, tax_rate_bp, round_off_enabled, charge_head_id, line_description)
         SELECT $1, tenant_id, property_id, amenity_id, member_id, starts_at + interval '2 days', ends_at + interval '2 days',
                tstzrange(starts_at + interval '2 days', ends_at + interval '2 days', '[)'), 1, true, 'confirmed', 'staff', 1,
                100, 18, 1032, $3, $4, 'online', tenant_id, '2026-12-01', 1800, true, tenant_id, 'Amenity booking'
           FROM bookings.booking WHERE id = $2`,
        [ids.next(), booking.id, total, roundOff],
      );
    await expect(insert(1100, 0)).rejects.toMatchObject({ code: '23514' });
    await expect(insert(1201, 51)).rejects.toMatchObject({ code: '23514' });
    await expect(insert(1099, -51)).rejects.toMatchObject({ code: '23514' });
    await expect(insert(1200, 50)).resolves.toBeDefined();
  });

  it('NFR-08: row-level security stays enabled and forced on bookings.booking', async () => {
    const [r] = (
      await db.superPool.query(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'bookings.booking'::regclass`,
      )
    ).rows;
    expect(r).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });
});
