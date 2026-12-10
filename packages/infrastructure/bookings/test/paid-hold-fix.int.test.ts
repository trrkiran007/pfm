import type { Booking, BookingChargeSnapshot } from '@propsquare/domain-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 3 fix pass over PostgreSQL (migration 0093; BKG-04, BR-BKG-08, BR-MNY-02, BR-MNY-03, OQ-229, owner ruling R16).
 * F7: the guard of 0092 also fixes, after insert, who and what a booking is (`amenity_id`, `unit_id`, `member_id`,
 * `created_by_kind`), the accepted terms (`terms_snapshot`) and the hold expiry (`hold_expires_at`), for every role: ps_app and
 * the owner (ps_migrator) alike; `currency` stays fixed. New checks: a round-off is -49 to +50 paise (half-up to the whole
 * rupee); round-off off means a round-off of 0, on means a whole-rupee total; a paid fee carries its charge head and line
 * description; a payment option needs a total of at least one paisa (R16); a booking without a payment option carries none of
 * the snapshot columns (the I3 free-row values only). The 0092 snapshot check (an option needs its rate and round-off setting)
 * is pinned. Status changes still write. Synthetic values only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const START = new Date('2026-12-21T04:30:00Z');
const END = new Date('2026-12-21T05:30:00Z');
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

/** An UPDATE as ps_app (RLS on); resolves to the error code, or null when it wrote. */
async function updateAsApp(tenantId: string, propertyId: string, bookingId: string, set: string) {
  try {
    await withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) =>
      tx.client.query(`UPDATE bookings.booking SET ${set} WHERE id = $1`, [bookingId]),
    );
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? 'unknown';
  }
}

/** An UPDATE as the owner of the table (ps_migrator, by SET LOCAL ROLE): the guard is a trigger, not a grant. */
async function updateAsOwner(tenantId: string, bookingId: string, set: string) {
  const c = await db.superPool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE ps_migrator');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    await c.query(`UPDATE bookings.booking SET ${set} WHERE id = $1`, [bookingId]);
    await c.query('COMMIT');
    return null;
  } catch (e) {
    await c.query('ROLLBACK');
    const { code, message } = e as { code?: string; message?: string };
    // The guard's own refusal (a column check such as currency = 'INR' would answer 23514 with another message).
    return /fixed when it is written/.test(message ?? '') ? (code ?? 'unknown') : `${code}:${message}`;
  } finally {
    c.release();
  }
}

const GUARDED: readonly (readonly [string, string])[] = [
  ['currency', "currency = 'USD'"],
  ['terms_snapshot', `terms_snapshot = '{"termsHash":"x"}'::jsonb`],
  ['unit_id', 'unit_id = tenant_id'],
  ['member_id', 'member_id = tenant_id'],
  ['amenity_id', 'amenity_id = $2'],
  ['created_by_kind', "created_by_kind = 'staff'"],
  ['hold_expires_at', "hold_expires_at = hold_expires_at + interval '1 hour'"],
];

describe('F7 / BR-BKG-08 the guard also fixes who and what a booking is, its terms and its hold expiry (0093)', () => {
  it.each(GUARDED)('BR-MNY-03 / OQ-229: ps_app cannot change %s of a stored booking (23514)', async (_c, set) => {
    const { tenantId, propertyId, booking } = await storedHold();
    const other = await seedAmenity(tenantId, propertyId);
    let refused: { code?: string; message?: string } | null;
    try {
      await withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) =>
        tx.client.query(
          `UPDATE bookings.booking SET ${set} WHERE id = $1`,
          [booking.id, other].slice(0, set.includes('$2') ? 2 : 1),
        ),
      );
      refused = null;
    } catch (e) {
      refused = e as { code?: string; message?: string };
    }
    // The guard itself refuses it (not only a column check: `currency` also has CHECK currency = 'INR' since 0022).
    expect(refused).toMatchObject({ code: '23514', message: expect.stringMatching(/fixed when it is written/) });
  });

  it.each([
    ...GUARDED.filter(([c]) => c !== 'amenity_id'),
    ['fee_minor', 'fee_minor = fee_minor + 1'],
    ['total_minor', 'total_minor = total_minor + 1'],
    ['collecting_entity_id', 'collecting_entity_id = tenant_id'],
    ['priced_on', 'priced_on = NULL'],
  ] as const)(
    'BR-MNY-03: not even the owner (ps_migrator) can change %s (the guard is a trigger, not a grant)',
    async (_c, set) => {
      const { tenantId, booking } = await storedHold();
      expect(await updateAsOwner(tenantId, booking.id, set)).toBe('23514');
    },
  );

  it('BKG-04: status changes still write as ps_app and as the owner, the snapshot and hold expiry unchanged', async () => {
    const { tenantId, propertyId, booking } = await storedHold();
    const expired = await repoIn(tenantId, propertyId, (r) =>
      r.expireStaleHolds(booking.amenityId, new Date('2027-01-01T00:00:00Z')),
    );
    expect(expired.map((b) => [b.status, b.holdExpiresAt?.toISOString()])).toEqual([
      ['expired', booking.holdExpiresAt!.toISOString()],
    ]);
    const other = await storedHold();
    expect(await updateAsOwner(other.tenantId, other.booking.id, "status = 'cancelled', version = 2")).toBeNull();
    expect(await updateAsApp(other.tenantId, other.propertyId, other.booking.id, 'refund_minor = 0')).toBeNull();
  });
});

describe('F7 / BR-MNY-02 / R16 the snapshot checks of 0093', () => {
  let serial = 0;
  /**
   * Inserts a booking (as the superuser, so only the checks decide) next to a stored hold, a fresh day each time. `cols` and
   * `vals` name the money and snapshot columns; resolves to `inserted` or to `<code>:<constraint>`.
   */
  async function insert(cols: Record<string, string>) {
    const { booking } = await stored();
    const day = String(++serial);
    const names = Object.keys(cols);
    const values = Object.values(cols);
    return db.superPool
      .query(
        `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                       head_count, exclusive, status, created_by_kind, version${names.map((n) => `, ${n}`).join('')})
         SELECT $1, tenant_id, property_id, amenity_id, member_id, starts_at + ($3 || ' days')::interval,
                ends_at + ($3 || ' days')::interval,
                tstzrange(starts_at + ($3 || ' days')::interval, ends_at + ($3 || ' days')::interval, '[)'), 1, true,
                'confirmed', 'consumer', 1${values.map((v) => `, ${v}`).join('')}
           FROM bookings.booking WHERE id = $2`,
        [ids.next(), booking.id, day],
      )
      .then(() => 'inserted')
      .catch((e: { code?: string; constraint?: string }) => `${e.code}:${e.constraint ?? ''}`);
  }
  let shared: Awaited<ReturnType<typeof storedHold>> | null = null;
  const stored = async () => (shared ??= await storedHold());

  /** A paid online row: fee 1,000.50 + tax 180.09 + deposit 0 = 1,180.59, round-off +41 to 1,181.00. */
  const paid = (over: Record<string, string> = {}) => ({
    fee_minor: '100050',
    tax_minor: '18009',
    deposit_minor: '0',
    round_off_minor: '41',
    total_minor: '118100',
    payment_option: "'online'",
    collecting_entity_id: 'tenant_id',
    priced_on: "'2026-12-01'",
    tax_rate_bp: '1800',
    round_off_enabled: 'true',
    charge_head_id: 'tenant_id',
    line_description: "'Amenity booking'",
    ...over,
  });

  it('BR-MNY-02: a complete paid row is accepted (the fixture the cases below change one column of)', async () => {
    expect(await insert(paid())).toBe('inserted');
  });

  it('BR-MNY-02: a round-off is -49 to +50 paise (half-up to the whole rupee)', async () => {
    // 1,000.41 + 180.09 = 1,180.50: half-up is +50 to 1,181.00, never -50 to 1,180.00.
    expect(await insert(paid({ fee_minor: '100041', round_off_minor: '-50', total_minor: '118000' }))).toBe(
      '23514:booking_round_off_whole_rupee',
    );
    expect(await insert(paid({ fee_minor: '100041', round_off_minor: '50', total_minor: '118100' }))).toBe('inserted');
    // 1,000.40 + 180.09 = 1,180.49: -49 to 1,180.00.
    expect(await insert(paid({ fee_minor: '100040', round_off_minor: '-49', total_minor: '118000' }))).toBe('inserted');
  });

  it('BR-MNY-02: round-off off means a round-off of 0', async () => {
    expect(await insert(paid({ round_off_enabled: 'false' }))).toBe('23514:booking_round_off_off_is_zero');
    expect(await insert(paid({ round_off_enabled: 'false', round_off_minor: '0', total_minor: '118059' }))).toBe(
      'inserted',
    );
  });

  it('BR-MNY-02: round-off on means a whole-rupee total', async () => {
    expect(await insert(paid({ round_off_minor: '0', total_minor: '118059' }))).toBe(
      '23514:booking_round_off_on_whole_total',
    );
  });

  it('OQ-229: a paid fee carries its charge head and its line description', async () => {
    expect(await insert(paid({ charge_head_id: 'NULL' }))).toBe('23514:booking_fee_line_snapshot');
    expect(await insert(paid({ line_description: 'NULL' }))).toBe('23514:booking_fee_line_snapshot');
    // A deposit alone has no fee line: no head and no description.
    expect(
      await insert(
        paid({
          fee_minor: '0',
          tax_minor: '0',
          deposit_minor: '50000',
          round_off_minor: '0',
          total_minor: '50000',
          tax_rate_bp: '0',
          charge_head_id: 'NULL',
          line_description: 'NULL',
        }),
      ),
    ).toBe('inserted');
  });

  it('R16: a payment option needs a total of at least one paisa', async () => {
    expect(
      await insert(
        paid({
          fee_minor: '40',
          tax_minor: '7',
          round_off_minor: '-47',
          total_minor: '0',
        }),
      ),
    ).toBe('23514:booking_paid_total_positive');
  });

  it('OQ-229: the 0092 snapshot check: an option needs its tax rate and its round-off setting', async () => {
    expect(await insert(paid({ tax_rate_bp: 'NULL' }))).toBe('23514:booking_payment_snapshot');
    expect(await insert(paid({ round_off_enabled: 'NULL' }))).toBe('23514:booking_payment_snapshot');
  });

  it('BKG-03: a booking without a payment option carries none of the snapshot columns; the I3 free row is accepted', async () => {
    const free = {
      fee_minor: '0',
      tax_minor: '0',
      deposit_minor: '0',
      round_off_minor: '0',
      total_minor: '0',
    };
    expect(await insert(free)).toBe('inserted');
    expect(await insert({ fee_minor: '0' })).toBe('inserted');
    for (const [column, value] of [
      ['charge_head_id', 'tenant_id'],
      ['tax_rate_bp', '0'],
      ['hsn_sac', "'999652'"],
      ['line_description', "'Amenity booking'"],
      ['round_off_enabled', 'false'],
      ['collecting_entity_id', 'tenant_id'],
      ['priced_on', "'2026-12-01'"],
    ] as const) {
      expect(await insert({ ...free, [column]: value }), column).toBe('23514:booking_free_no_snapshot');
    }
    expect(await insert({ ...free, deposit_minor: '50', round_off_minor: '-50', total_minor: '0' })).toMatch(/^23514:/);
  });

  it('F7: the 0093 checks are validated (added NOT VALID, then VALIDATE CONSTRAINT)', async () => {
    const rows = (
      await db.superPool.query(
        `SELECT conname, convalidated FROM pg_constraint
          WHERE conrelid = 'bookings.booking'::regclass AND conname = ANY($1) ORDER BY conname`,
        [
          [
            'booking_fee_line_snapshot',
            'booking_free_no_snapshot',
            'booking_paid_total_positive',
            'booking_round_off_off_is_zero',
            'booking_round_off_on_whole_total',
            'booking_round_off_whole_rupee',
          ],
        ],
      )
    ).rows;
    expect(rows).toEqual([
      { conname: 'booking_fee_line_snapshot', convalidated: true },
      { conname: 'booking_free_no_snapshot', convalidated: true },
      { conname: 'booking_paid_total_positive', convalidated: true },
      { conname: 'booking_round_off_off_is_zero', convalidated: true },
      { conname: 'booking_round_off_on_whole_total', convalidated: true },
      { conname: 'booking_round_off_whole_rupee', convalidated: true },
    ]);
  });
});
