import type { Booking, BookingState } from '@propsquare/domain-bookings';
import { isAffectedByBlackout } from '@propsquare/domain-bookings';
import { UuidV7Generator, withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DrizzleBookingRepository } from '../src/repositories';
import { startDb, type TestDb } from './support/db';

/**
 * OQ-53 verification: the SQL of `affectedByBlackout` and the pure domain predicate `isAffectedByBlackout` must agree
 * over every status and every boundary position, and both must agree with the written expectation (so that a shared
 * mistake in the two cannot pass). Real PostgreSQL as ps_app (RLS enforced).
 */
let db: TestDb;
const ids = new UuidV7Generator();
const NOW = new Date('2026-12-01T00:00:00Z');
const FROM = new Date('2026-12-10T11:00:00Z');
const TO = new Date('2026-12-10T12:00:00Z');
const at = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00Z`);
const BLACKOUT = {
  id: '00000000-0000-7000-8000-0000000000b1',
  startsAt: FROM,
  endsAt: TO,
  reason: 'x',
  closure: false,
};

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
     VALUES ($1,$2,$3,$4,'Court',500,'active','shared','auto_confirm',60,0,'{}'::jsonb,'{}'::jsonb,1)`,
    [amenity, tenant, property, `Hall ${amenity}`],
  );
  return amenity;
}

function bookingOf(
  tenantId: string,
  propertyId: string,
  amenityId: string,
  status: BookingState,
  startsAt: Date,
  endsAt: Date,
  blockedUntil: Date,
  holdExpiresAt: Date | null,
): Booking {
  return {
    id: ids.next(),
    tenantId,
    propertyId,
    amenityId,
    unitId: null,
    memberId: ids.next(),
    startsAt,
    endsAt,
    blockedUntil,
    headCount: 1,
    exclusive: false,
    status,
    holdExpiresAt: status === 'held' ? holdExpiresAt : null,
    feeMinor: 0n,
    taxMinor: 0n,
    depositMinor: 0n,
    refundMinor: 0n,
    currency: 'INR',
    termsHash: 'a'.repeat(64),
    canonicalTerms: 'terms',
    amenitySnapshot: {
      mode: 'shared',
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

const repoRun = <T>(tenant: string, property: string, fn: (r: DrizzleBookingRepository) => Promise<T>) =>
  withTenantTransaction(db.appPool, { tenantId: tenant, propertyId: property }, (tx) =>
    fn(new DrizzleBookingRepository(tx.db, tenant, property, null, ids)),
  );

const STATUSES: BookingState[] = [
  'held',
  'pending_approval',
  'confirmed',
  'checked_in',
  'completed',
  'no_show',
  'cancelled',
  'rejected',
  'expired',
];
const SLOT_BLOCKING: ReadonlySet<BookingState> = new Set(['pending_approval', 'confirmed', 'checked_in', 'held']);

/** Position of the booking against the blackout [11:00, 12:00) and whether the written rule says it overlaps. */
const POSITIONS: { name: string; start: string; end: string; blockedUntil?: string; overlaps: boolean }[] = [
  { name: 'ends exactly at the blackout start', start: '10:00', end: '11:00', overlaps: false },
  { name: 'ends one minute into the blackout', start: '10:00', end: '11:01', overlaps: true },
  { name: 'starts one minute before the blackout end', start: '11:59', end: '12:30', overlaps: true },
  { name: 'starts exactly at the blackout end', start: '12:00', end: '13:00', overlaps: false },
  { name: 'encloses the blackout', start: '10:00', end: '13:00', overlaps: true },
  { name: 'is inside the blackout', start: '11:15', end: '11:45', overlaps: true },
  { name: 'is identical to the blackout', start: '11:00', end: '12:00', overlaps: true },
  {
    name: 'only its buffer reaches the blackout',
    start: '09:00',
    end: '10:30',
    blockedUntil: '11:30',
    overlaps: false,
  },
  { name: 'is the day before', start: '10:00', end: '11:00', overlaps: false },
];

const HOLDS: { name: string; expires: Date; lapsed: boolean }[] = [
  { name: 'hold lapsed a second ago', expires: new Date(NOW.getTime() - 1000), lapsed: true },
  { name: 'hold lapses exactly now', expires: NOW, lapsed: true },
  { name: 'hold lapses a second from now', expires: new Date(NOW.getTime() + 1000), lapsed: false },
];

describe('OQ-53 SQL equals the domain predicate over every status and boundary', () => {
  it('OQ-53: the status x position matrix (9 x 9, holds x 3 expiries) is the same in SQL, in the domain and in the written rule', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    const rows: { booking: Booking; expected: boolean; label: string }[] = [];
    for (const status of STATUSES) {
      for (const pos of POSITIONS) {
        const day = pos.name === 'is the day before' ? '2026-12-09' : '2026-12-10';
        const mk = (hhmm: string) => new Date(`${day}T${hhmm}:00Z`);
        const holds = status === 'held' ? HOLDS : [{ name: 'n/a', expires: NOW, lapsed: false }];
        for (const hold of holds) {
          const booking = bookingOf(
            tenant,
            property,
            amenity,
            status,
            mk(pos.start),
            mk(pos.end),
            mk(pos.blockedUntil ?? pos.end),
            hold.expires,
          );
          const blocks = SLOT_BLOCKING.has(status) && !(status === 'held' && hold.lapsed);
          rows.push({
            booking,
            expected: blocks && pos.overlaps,
            label: `${status} / ${pos.name} / ${hold.name}`,
          });
        }
      }
    }
    await repoRun(tenant, property, async (repo) => {
      for (const r of rows) await repo.insert(r.booking);
    });
    const page = await repoRun(tenant, property, (r) =>
      r.affectedByBlackout({ amenityId: amenity, from: FROM, to: TO, now: NOW }, { limit: 200 }),
    );
    const sql = new Set(page.items.map((b) => b.id));
    expect(page.nextCursor).toBeNull();
    const mismatches: string[] = [];
    for (const r of rows) {
      const domain = isAffectedByBlackout(r.booking, BLACKOUT, NOW);
      if (sql.has(r.booking.id) !== domain || domain !== r.expected) {
        mismatches.push(`${r.label}: sql=${sql.has(r.booking.id)} domain=${domain} rule=${r.expected}`);
      }
    }
    expect(mismatches).toEqual([]);
    // 4 blocking cases (3 states and the unlapsed hold) x 5 overlapping positions.
    expect(rows.filter((r) => r.expected).length).toBe(20);
    expect(sql.size).toBe(rows.filter((r) => r.expected).length);
  });

  it('OQ-53: a booking at the same clock time on the next day is not listed', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    const near = bookingOf(tenant, property, amenity, 'confirmed', at('11:00'), at('12:00'), at('12:00'), null);
    const nextDay = bookingOf(
      tenant,
      property,
      amenity,
      'confirmed',
      new Date('2026-12-11T11:00:00Z'),
      new Date('2026-12-11T12:00:00Z'),
      new Date('2026-12-11T12:00:00Z'),
      null,
    );
    await repoRun(tenant, property, async (r) => {
      await r.insert(near);
      await r.insert(nextDay);
    });
    const page = await repoRun(tenant, property, (r) =>
      r.affectedByBlackout({ amenityId: amenity, from: FROM, to: TO, now: NOW }, { limit: 10 }),
    );
    expect(page.items.map((b) => b.id)).toEqual([near.id]);
  });
});

describe('OQ-53 scope and paging of the SQL', () => {
  it('OQ-53 (NFR-08): another amenity, another property of the same tenant and another tenant never leak into the list', async () => {
    const tenant = ids.next();
    const p1 = ids.next();
    const p2 = ids.next();
    const mine = await seedAmenity(tenant, p1);
    const sibling = await seedAmenity(tenant, p1);
    const elsewhere = await seedAmenity(tenant, p2);
    const own = bookingOf(tenant, p1, mine, 'confirmed', at('11:00'), at('12:00'), at('12:00'), null);
    const siblingBooking = bookingOf(tenant, p1, sibling, 'confirmed', at('11:00'), at('12:00'), at('12:00'), null);
    const otherProperty = bookingOf(tenant, p2, elsewhere, 'confirmed', at('11:00'), at('12:00'), at('12:00'), null);
    await repoRun(tenant, p1, async (r) => {
      await r.insert(own);
      await r.insert(siblingBooking);
    });
    await repoRun(tenant, p2, (r) => r.insert(otherProperty).then(() => undefined));
    const q = { amenityId: mine, from: FROM, to: TO, now: NOW };
    expect((await repoRun(tenant, p1, (r) => r.affectedByBlackout(q, { limit: 50 }))).items.map((b) => b.id)).toEqual([
      own.id,
    ]);
    // The amenity of property 1 asked through property 2's context, and through another tenant: nothing.
    expect((await repoRun(tenant, p2, (r) => r.affectedByBlackout(q, { limit: 50 }))).items).toEqual([]);
    const otherTenant = ids.next();
    expect((await repoRun(otherTenant, p1, (r) => r.affectedByBlackout(q, { limit: 50 }))).items).toEqual([]);
    expect(
      (await repoRun(otherTenant, p2, (r) => r.affectedByBlackout({ ...q, amenityId: elsewhere }, { limit: 50 })))
        .items,
    ).toEqual([]);
  });

  it('OQ-53: bookings with the same start are paged by id, one at a time, none skipped and none repeated', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    const same = Array.from({ length: 5 }, () =>
      bookingOf(tenant, property, amenity, 'confirmed', at('11:00'), at('11:30'), at('11:30'), null),
    );
    await repoRun(tenant, property, async (r) => {
      for (const b of same) await r.insert(b);
    });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await repoRun(tenant, property, (r) =>
        r.affectedByBlackout(
          { amenityId: amenity, from: FROM, to: TO, now: NOW },
          { limit: 1, ...(cursor ? { cursor } : {}) },
        ),
      );
      seen.push(...page.items.map((b) => b.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(same.map((b) => b.id).sort());
  });

  it('OQ-53: a limit above 200 is clamped to 200 and a limit of 0 falls back to the default, never an error', async () => {
    const tenant = ids.next();
    const property = ids.next();
    const amenity = await seedAmenity(tenant, property);
    await repoRun(tenant, property, (r) =>
      r
        .insert(bookingOf(tenant, property, amenity, 'confirmed', at('11:00'), at('11:30'), at('11:30'), null))
        .then(() => undefined),
    );
    const q = { amenityId: amenity, from: FROM, to: TO, now: NOW };
    expect((await repoRun(tenant, property, (r) => r.affectedByBlackout(q, { limit: 100_000 }))).items).toHaveLength(1);
    expect((await repoRun(tenant, property, (r) => r.affectedByBlackout(q, { limit: 0 }))).items).toHaveLength(1);
  });
});
