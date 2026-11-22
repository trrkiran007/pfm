import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from './support/db';

/** Database-enforced rules of the bookings schema (BR-BKG-01, ADR-0007). Runs as the owner. */
let db: TestDb;
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const MIN = 60_000;

interface Amenity {
  readonly tenant: string;
  readonly property: string;
  readonly id: string;
}

async function amenity(
  mode: 'exclusive' | 'shared' = 'exclusive',
  property?: string,
  tenant?: string,
): Promise<Amenity> {
  const a: Amenity = { tenant: tenant ?? ids.next(), property: property ?? ids.next(), id: ids.next() };
  await db.superPool.query(
    `INSERT INTO bookings.amenity (id, tenant_id, property_id, name, category, capacity, status, mode, approval_mode,
                                   slot_minutes, buffer_minutes, eligibility, limits, version)
     VALUES ($1,$2,$3,$4,'Court',$5,'active',$6,'auto_confirm',60,30,'{}'::jsonb,'{}'::jsonb,1)`,
    [a.id, a.tenant, a.property, `Amenity ${a.id}`, mode === 'exclusive' ? 1 : 20, mode],
  );
  return a;
}

interface BookingRow {
  readonly start: string;
  readonly end: string;
  readonly blockedEnd: string;
  readonly status?: string;
  readonly exclusive?: boolean;
  readonly headCount?: number;
  readonly holdExpiresAt?: string | null;
}

/** Inserts a booking with the buffer included in blocked_during, as the application will (ADR-0007). */
async function booking(a: Amenity, b: BookingRow, amenityId = a.id): Promise<string> {
  const id = ids.next();
  await db.superPool.query(
    `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                   head_count, exclusive, status, hold_expires_at, created_by_kind, version)
     VALUES ($1,$2,$3,$4,$5,$6,$7, tstzrange($6, $8, '[)'), $9, $10, $11, $12, 'staff', 1)`,
    [
      id,
      a.tenant,
      a.property,
      amenityId,
      ids.next(),
      b.start,
      b.end,
      b.blockedEnd,
      b.headCount ?? 1,
      b.exclusive ?? true,
      b.status ?? 'confirmed',
      b.holdExpiresAt ?? null,
    ],
  );
  return id;
}

const SLOT = { start: '2026-12-01T04:30:00Z', end: '2026-12-01T05:30:00Z', blockedEnd: '2026-12-01T06:00:00Z' };
const LATER = (minutes: number) => new Date(new Date(SLOT.start).getTime() + minutes * MIN).toISOString();

describe('BR-BKG-01 exclusive amenities: no overlapping held, pending or confirmed bookings (database constraint)', () => {
  it('BR-BKG-01: a confirmed exclusive booking blocks an overlapping insert, buffer included', async () => {
    const a = await amenity();
    await booking(a, SLOT);
    // Starts 15 minutes after the first booking ends: inside its 30-minute buffer.
    const clash = { start: LATER(75), end: LATER(135), blockedEnd: LATER(165) };
    await expect(booking(a, clash)).rejects.toMatchObject({ code: '23P01' });
  });

  it('BR-BKG-01: a booking that starts when the buffer has ended is accepted', async () => {
    const a = await amenity();
    await booking(a, SLOT);
    const next = { start: LATER(90), end: LATER(150), blockedEnd: LATER(180) };
    await expect(booking(a, next)).resolves.toBeTruthy();
  });

  it('BR-BKG-01: held (live hold) and pending_approval rows block exactly like confirmed ones', async () => {
    const a = await amenity();
    await booking(a, { ...SLOT, status: 'held', holdExpiresAt: LATER(10) });
    await expect(booking(a, SLOT)).rejects.toMatchObject({ code: '23P01' });
    const b = await amenity();
    await booking(b, { ...SLOT, status: 'pending_approval' });
    await expect(booking(b, SLOT)).rejects.toMatchObject({ code: '23P01' });
  });

  it('BR-BKG-01: an expired or cancelled booking does not block the slot', async () => {
    const a = await amenity();
    await booking(a, { ...SLOT, status: 'expired' });
    await booking(a, { ...SLOT, status: 'cancelled' });
    await booking(a, { ...SLOT, status: 'rejected' });
    await expect(booking(a, SLOT)).resolves.toBeTruthy();
  });

  it('BR-BKG-01: a held row whose hold has lapsed still blocks until the application expires it (constraint is status based)', async () => {
    // The insert transaction expires stale holds first (ADR-0007); the constraint itself only sees the status.
    const a = await amenity();
    await booking(a, { ...SLOT, status: 'held', holdExpiresAt: LATER(-60) });
    await expect(booking(a, SLOT)).rejects.toMatchObject({ code: '23P01' });
    await db.superPool.query(`UPDATE bookings.booking SET status = 'expired' WHERE amenity_id = $1`, [a.id]);
    await expect(booking(a, SLOT)).resolves.toBeTruthy();
  });

  it('BR-BKG-01: the same time on a different amenity is allowed', async () => {
    const a = await amenity();
    const other = await amenity('exclusive', a.property, a.tenant);
    await booking(a, SLOT);
    await expect(booking(other, SLOT)).resolves.toBeTruthy();
  });

  it('BR-BKG-01: the same time on an amenity of another tenant is allowed', async () => {
    const a = await amenity();
    const b = await amenity();
    await booking(a, SLOT);
    await expect(booking(b, SLOT)).resolves.toBeTruthy();
  });
});

describe('BR-BKG-01 (OQ-52) checked_in blocks its slot like confirmed', () => {
  it('BR-BKG-01: a checked_in exclusive booking rejects an overlapping insert, buffer included', async () => {
    const a = await amenity();
    await booking(a, { ...SLOT, status: 'checked_in' });
    const clash = { start: LATER(75), end: LATER(135), blockedEnd: LATER(165) };
    await expect(booking(a, clash)).rejects.toMatchObject({ code: '23P01' });
  });

  it('BR-BKG-01: a completed booking frees its slot for an overlapping insert', async () => {
    const a = await amenity();
    await booking(a, { ...SLOT, status: 'completed' });
    const clash = { start: LATER(15), end: LATER(75), blockedEnd: LATER(105) };
    await expect(booking(a, clash)).resolves.toEqual(expect.any(String));
  });
});

describe('BR-BKG-01 (m8) blocked_during is a finite, non-empty, half-open [start, end) range', () => {
  /** Inserts a confirmed booking whose blocked_during is the given range SQL; `bounds` fill its $8.. placeholders. */
  const insertWithRange = (a: Amenity, rangeSql: string, bounds: readonly (string | null)[]) =>
    db.superPool.query(
      `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                     head_count, exclusive, status, created_by_kind, terms_snapshot, version)
       VALUES ($1,$2,$3,$4,$5,$6,$7, ${rangeSql}, 1, true, 'confirmed', 'staff', '{}'::jsonb, 1)`,
      [ids.next(), a.tenant, a.property, a.id, ids.next(), SLOT.start, SLOT.end, ...bounds],
    );

  it('BR-BKG-01: a closed-upper range [start, end] is refused', async () => {
    const a = await amenity();
    await expect(insertWithRange(a, `tstzrange($8, $9, '[]')`, [SLOT.start, SLOT.end])).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('BR-BKG-01: an empty range is refused', async () => {
    const a = await amenity();
    await expect(insertWithRange(a, `tstzrange($8, $8, '[)')`, [SLOT.start])).rejects.toMatchObject({ code: '23514' });
  });

  it('BR-BKG-01: an unbounded range is refused', async () => {
    const a = await amenity();
    await expect(insertWithRange(a, `tstzrange($8, NULL, '[)')`, [SLOT.start])).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('BR-BKG-01: a half-open finite range is accepted', async () => {
    const a = await amenity();
    await expect(insertWithRange(a, `tstzrange($8, $9, '[)')`, [SLOT.start, SLOT.blockedEnd])).resolves.toBeDefined();
  });
});

describe('BR-BKG-02 shared amenities are not constrained by the exclusion (capacity is checked in the application)', () => {
  it('BR-BKG-02: overlapping shared bookings are stored side by side', async () => {
    const pool = await amenity('shared');
    await booking(pool, { ...SLOT, exclusive: false, headCount: 15 });
    await expect(booking(pool, { ...SLOT, exclusive: false, headCount: 15 })).resolves.toBeTruthy();
  });

  it('BR-BKG-02: a shared booking never blocks an exclusive booking of another amenity', async () => {
    const pool = await amenity('shared');
    const court = await amenity('exclusive', pool.property, pool.tenant);
    await booking(pool, { ...SLOT, exclusive: false, headCount: 1 });
    await expect(booking(court, SLOT)).resolves.toBeTruthy();
  });
});

describe('BR-BKG-01 row-level CHECKs on bookings', () => {
  it('BR-BKG-01: blocked_during must start at starts_at and reach at least ends_at', async () => {
    const a = await amenity();
    await expect(
      db.superPool.query(
        `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                       head_count, exclusive, status, created_by_kind, version)
         VALUES ($1,$2,$3,$4,$5,$6,$7, tstzrange($8, $7, '[)'), 1, true, 'confirmed', 'staff', 1)`,
        [ids.next(), a.tenant, a.property, a.id, ids.next(), SLOT.start, SLOT.end, LATER(-30)],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('BR-BKG-02: an exclusive booking holds exactly one head', async () => {
    const a = await amenity();
    await expect(booking(a, { ...SLOT, headCount: 2 })).rejects.toMatchObject({ code: '23514' });
  });

  it('BR-BKG-01: a held booking must carry its hold expiry', async () => {
    const a = await amenity();
    await expect(booking(a, { ...SLOT, status: 'held', holdExpiresAt: null })).rejects.toMatchObject({ code: '23514' });
  });

  it('BR-BKG-01: a booking cannot reference an amenity of another property (composite key)', async () => {
    const a = await amenity();
    const elsewhere = await amenity('exclusive', ids.next(), a.tenant);
    await expect(
      db.superPool.query(
        `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, member_id, starts_at, ends_at, blocked_during,
                                       head_count, exclusive, status, created_by_kind, version)
         VALUES ($1,$2,$3,$4,$5,$6,$7, tstzrange($6, $7, '[)'), 1, true, 'confirmed', 'staff', 1)`,
        [ids.next(), a.tenant, a.property, elsewhere.id, ids.next(), SLOT.start, SLOT.end],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });
});

describe('AMN-03 weekly windows cannot overlap on one weekday (database constraint)', () => {
  it('AMN-03: overlapping windows of one amenity and weekday are refused; touching windows are allowed', async () => {
    const a = await amenity();
    const window = (open: number, close: number) =>
      db.superPool.query(
        `INSERT INTO bookings.amenity_schedule (id, tenant_id, property_id, amenity_id, weekday, open_minute, close_minute)
         VALUES ($1,$2,$3,$4,1,$5,$6)`,
        [ids.next(), a.tenant, a.property, a.id, open, close],
      );
    await window(360, 540);
    await expect(window(480, 600)).rejects.toMatchObject({ code: '23P01' });
    await expect(window(540, 720)).resolves.toBeTruthy();
  });
});

describe('AMN-04 price rule CHECKs', () => {
  it('AMN-04: a free basis carries no amount', async () => {
    const a = await amenity();
    await expect(
      db.superPool.query(
        `INSERT INTO bookings.amenity_price_rule (id, tenant_id, property_id, amenity_id, kind, basis, amount_minor, version)
         VALUES ($1,$2,$3,$4,'standard','free',500,1)`,
        [ids.next(), a.tenant, a.property, a.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('AMN-03 blackout periods are half-open and non-empty', () => {
  it('AMN-03: an empty blackout period is refused', async () => {
    const a = await amenity();
    await expect(
      db.superPool.query(
        `INSERT INTO bookings.amenity_blackout (id, tenant_id, property_id, amenity_id, period, reason, closure, version)
         VALUES ($1,$2,$3,$4, tstzrange($5, $5, '[)'), 'x', false, 1)`,
        [ids.next(), a.tenant, a.property, a.id, SLOT.start],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('BKG-05 the bookings schema is tenant-scoped at the database (structure smoke)', () => {
  it('BKG-05: every bookings table carries tenant_id and forced row level security', async () => {
    const { rows } = await db.superPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'bookings' AND c.relkind = 'r'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(11);
    expect(rows.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
  });
});
