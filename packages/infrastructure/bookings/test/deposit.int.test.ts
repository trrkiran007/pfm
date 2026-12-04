import type { Booking, BookingChargeSnapshot, BookingState } from '@propsquare/domain-bookings';
import type { BookingDepositRow, BookingPaymentRow } from '@propsquare/application-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DrizzleBookingDepositRepository,
  DrizzleBookingPaymentRepository,
  DrizzleBookingRepository,
} from '../src/repositories';
import { bookingJobTxOn } from '../src/unit-of-work';
import { startDb, type TestDb } from './support/db';

/**
 * I6 slice 8 over PostgreSQL (migration 0108; BKG-12, OQ-220, BR-MNY-01, BR-MNY-03, NFR-08). A deposit decision is written once
 * per booking (unique), read back in its property only (RLS), and never changed or deleted for any role (a trigger). Its checks
 * hold the domain's shape: held = released + deducted, the state names the split, a deduction has a reason of 1 to 300 characters
 * and a release in full has none, the system only releases in full, and the decision names a booking of its tenant and property
 * that took that deposit. The flag-off sweep's claim takes only ended paid bookings (a placing payment decision, a releasable
 * status, a deposit, no decision) of its tenant, FOR UPDATE SKIP LOCKED. Synthetic values only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const START = new Date('2026-12-01T04:30:00Z');
/** Two hours after START: a booking of one hour starting at START has ended. */
const AFTER = new Date(START.getTime() + 2 * 3_600_000);
const KEK = Buffer.alloc(32, 9);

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
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
});

function paid(tenantId: string, propertyId: string, amenityId: string, status: BookingState, startsAt: Date): Booking {
  const c = charge();
  return {
    id: ids.next(),
    tenantId,
    propertyId,
    amenityId,
    unitId: ids.next(),
    memberId: ids.next(),
    startsAt,
    endsAt: new Date(startsAt.getTime() + 3_600_000),
    blockedUntil: new Date(startsAt.getTime() + 3_600_000),
    headCount: 1,
    exclusive: true,
    status,
    holdExpiresAt: null,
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

interface Repos {
  bookings: DrizzleBookingRepository;
  payments: DrizzleBookingPaymentRepository;
  deposits: DrizzleBookingDepositRepository;
}

const inTx = <T>(tenantId: string, propertyId: string, fn: (r: Repos) => Promise<T>) =>
  withTenantTransaction(db.appPool, { tenantId, propertyId }, (tx) =>
    fn({
      bookings: new DrizzleBookingRepository(tx.db, tenantId, propertyId, null, ids),
      payments: new DrizzleBookingPaymentRepository(tx.db, tenantId, propertyId, null),
      deposits: new DrizzleBookingDepositRepository(tx.db, tenantId, propertyId, null),
    }),
  );

const codeOf = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
    return null;
  } catch (e) {
    const x = e as { code?: string; cause?: { code?: string } };
    return x.code ?? x.cause?.code ?? 'unknown';
  }
};

interface Stored {
  tenantId: string;
  propertyId: string;
  booking: Booking;
  accountId: string;
}

async function stored(
  opts: {
    status?: BookingState;
    startsAt?: Date;
    tenantId?: string;
    payment?: BookingPaymentRow['outcome'] | null;
  } = {},
): Promise<Stored> {
  const tenantId = opts.tenantId ?? ids.next();
  const propertyId = ids.next();
  const amenityId = await seedAmenity(tenantId, propertyId);
  const booking = paid(tenantId, propertyId, amenityId, opts.status ?? 'confirmed', opts.startsAt ?? START);
  const accountId = ids.next();
  await inTx(tenantId, propertyId, async ({ bookings, payments }) => {
    await bookings.insert(booking);
    if (opts.payment !== null)
      await payments.insert({
        id: ids.next(),
        bookingId: booking.id,
        paymentId: ids.next(),
        reservationId: null,
        accountId,
        amountMinor: 677_000n,
        source: 'online',
        outcome: opts.payment ?? 'confirmed',
        reason: opts.payment === 'unplaced' ? 'slot_taken' : null,
      });
  });
  return { tenantId, propertyId, booking, accountId };
}

const decision = (s: Stored, over: Partial<BookingDepositRow> = {}): BookingDepositRow => ({
  id: ids.next(),
  tenantId: s.tenantId,
  propertyId: s.propertyId,
  bookingId: s.booking.id,
  accountId: s.accountId,
  state: 'partially_released',
  heldMinor: 500_000n,
  releasedMinor: 350_000n,
  deductedMinor: 150_000n,
  reason: 'Broken chairs',
  decidedBy: 'staff',
  decidedAt: AFTER,
  decidedByUserId: ids.next(),
  ...over,
});

describe('BKG-12 / OQ-220 the deposit decision row (migration 0108)', () => {
  it('BKG-12: a decision is written and read back with its reason in its property (batched by booking)', async () => {
    const s = await stored();
    const row = decision(s);
    await inTx(s.tenantId, s.propertyId, ({ deposits }) => deposits.insert(row));
    expect(
      await inTx(s.tenantId, s.propertyId, ({ deposits }) => deposits.ofBookings([s.booking.id, ids.next()])),
    ).toEqual([row]);
    expect(await inTx(s.tenantId, s.propertyId, ({ deposits }) => deposits.ofBookings([]))).toEqual([]);
  });

  it('OQ-220: a deposit is decided once: a second decision for the booking is refused (unique, 23505)', async () => {
    const s = await stored();
    await inTx(s.tenantId, s.propertyId, ({ deposits }) => deposits.insert(decision(s)));
    expect(
      await codeOf(
        inTx(s.tenantId, s.propertyId, ({ deposits }) =>
          deposits.insert(decision(s, { state: 'released', releasedMinor: 500_000n, deductedMinor: 0n, reason: null })),
        ),
      ),
    ).toBe('23505');
  });

  it.each([
    ['held is not released + deducted', { releasedMinor: 400_000n }],
    ['a deduction without a reason', { reason: null }],
    ['a full release with a reason', { state: 'released' as const, releasedMinor: 500_000n, deductedMinor: 0n }],
    ['a forfeiture that releases money', { state: 'forfeited' as const }],
    ['a reason of 301 characters', { reason: 'x'.repeat(301) }],
    ['a blank reason', { reason: '   ' }],
    ['the system deciding a part release', { decidedBy: 'system' as const, decidedByUserId: null }],
    ['a staff decision naming no user', { decidedByUserId: null }],
    ['a held amount the booking did not take', { heldMinor: 600_000n, releasedMinor: 450_000n }],
  ])('BR-MNY-01 / BKG-12: %s is refused (23514)', async (_label, over) => {
    const s = await stored();
    expect(await codeOf(inTx(s.tenantId, s.propertyId, ({ deposits }) => deposits.insert(decision(s, over))))).toBe(
      '23514',
    );
  });

  it('BKG-12: a decision naming a booking of another property, or none, is refused (23514)', async () => {
    const s = await stored();
    const other = await stored({ tenantId: s.tenantId });
    expect(
      await codeOf(
        inTx(s.tenantId, s.propertyId, ({ deposits }) => deposits.insert(decision(s, { bookingId: other.booking.id }))),
      ),
    ).toBe('23514');
    expect(
      await codeOf(
        inTx(s.tenantId, s.propertyId, ({ deposits }) => deposits.insert(decision(s, { bookingId: ids.next() }))),
      ),
    ).toBe('23514');
  });

  it('BR-MNY-03: a decision is never updated or deleted, by ps_app or by the owner (42501)', async () => {
    const s = await stored();
    const row = decision(s);
    await inTx(s.tenantId, s.propertyId, ({ deposits }) => deposits.insert(row));
    for (const sql of [
      `UPDATE bookings.booking_deposit SET reason = 'Other' WHERE id = $1`,
      `DELETE FROM bookings.booking_deposit WHERE id = $1`,
    ]) {
      expect(
        await codeOf(
          withTenantTransaction(db.appPool, { tenantId: s.tenantId, propertyId: s.propertyId }, (tx) =>
            tx.client.query(sql, [row.id]),
          ),
        ),
        sql,
      ).toBe('42501');
      expect(await codeOf(db.superPool.query(sql, [row.id])), sql).toBe('42501');
    }
    const { rows } = await db.superPool.query(
      `SELECT has_table_privilege('ps_system', 'bookings.booking_deposit', 'SELECT') AS sys,
              has_table_privilege('ps_readonly', 'bookings.booking_deposit', 'SELECT') AS ro,
              has_table_privilege('ps_app', 'bookings.booking_deposit', 'UPDATE') AS upd`,
    );
    expect(rows[0]).toEqual({ sys: false, ro: false, upd: false });
  });

  it('@isolation NFR-08: another tenant or another property reads no decision; RLS is enabled and forced', async () => {
    const s = await stored();
    await inTx(s.tenantId, s.propertyId, ({ deposits }) => deposits.insert(decision(s)));
    expect(await inTx(ids.next(), s.propertyId, ({ deposits }) => deposits.ofBookings([s.booking.id]))).toEqual([]);
    expect(await inTx(s.tenantId, ids.next(), ({ deposits }) => deposits.ofBookings([s.booking.id]))).toEqual([]);
    // ct m6 / MG7: RLS alone (raw SQL as ps_app, no repository filter): the property policy hides the row from another property
    // of the same tenant; the right property sees it.
    const raw = (propertyId: string) =>
      withTenantTransaction(db.appPool, { tenantId: s.tenantId, propertyId }, async (tx) =>
        Number(
          (
            await tx.client.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM bookings.booking_deposit WHERE booking_id = $1`,
              [s.booking.id],
            )
          ).rows[0]!.n,
        ),
      );
    expect(await raw(ids.next())).toBe(0);
    expect(await raw(s.propertyId)).toBe(1);
    const [rls] = (
      await db.superPool.query(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'bookings.booking_deposit'::regclass`,
      )
    ).rows;
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });
});

describe('OQ-220 the flag-off sweep claim', () => {
  const claim = (tenantId: string, now: Date) =>
    withTenantTransaction(db.appPool, { tenantId }, (tx) =>
      bookingJobTxOn(tx, tenantId, { kek: KEK, ids, clock: { now: () => now } }).depositSweep!.claimEnded(now, 50),
    );

  it('OQ-220: only ended paid bookings of the tenant with a placing payment and an undecided deposit are claimed, oldest end first', async () => {
    const tenantId = ids.next();
    const early = await stored({ tenantId, startsAt: new Date(START.getTime() - 3_600_000) });
    const atEnd = await stored({ tenantId });
    const noShow = await stored({ tenantId, status: 'no_show' });
    const pending = await stored({ tenantId, payment: 'pending_approval', status: 'completed' });
    const future = await stored({ tenantId, startsAt: new Date(AFTER.getTime()) });
    const cancelled = await stored({ tenantId, status: 'checked_in', payment: 'unplaced' });
    const unpaid = await stored({ tenantId, payment: null });
    const decided = await stored({ tenantId });
    await inTx(tenantId, decided.propertyId, ({ deposits }) => deposits.insert(decision(decided)));
    const foreign = await stored();
    const claimed = (await claim(tenantId, new Date(START.getTime() + 3_600_000))).map((b) => b.id);
    expect(claimed).toEqual([early.booking.id, atEnd.booking.id, noShow.booking.id, pending.booking.id]);
    for (const out of [future, cancelled, unpaid, decided, foreign]) expect(claimed).not.toContain(out.booking.id);
    expect((await claim(tenantId, new Date(START.getTime() + 3_600_000 - 1))).map((b) => b.id)).toEqual([
      early.booking.id,
    ]);
  });

  it('OQ-220: a booking row another transaction holds (a staff release) is skipped, not waited for (SKIP LOCKED)', async () => {
    const s = await stored();
    const client = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [s.tenantId]);
      await client.query(`SELECT id FROM bookings.booking WHERE id = $1 FOR UPDATE`, [s.booking.id]);
      expect(await claim(s.tenantId, AFTER)).toEqual([]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect((await claim(s.tenantId, AFTER)).map((b) => b.id)).toEqual([s.booking.id]);
  });
});
