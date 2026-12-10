import { randomUUID } from 'node:crypto';
import { BOOKINGS_EVENT_SCHEMAS } from '@propsquare/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { buildWorld, type TenantWorld, type World } from './support/world';
import { bookingChargeHead, putAmenityWrite } from './support/amenity';

/**
 * I3 traceability gap tests (QA review): rules whose acceptance criterion was proven only in the domain layer or only
 * by response codes. Each test states Given / When / Then and reads the database as well as the response.
 * Covered: AMN-02 mode guard, AMN-05 occupancy types, AMN-06 advance window / notice / per-member cap, BR-BKG-08
 * snapshot after edits, BKG-10 offsets for future bookings only, E2E-07 repeated and on an approval amenity,
 * BR-BKG-02 mixed head counts and multi-slot bookings, BR-BKG-04 database truth, cancel-vs-approve and
 * closure-vs-create outcomes, and the outbox payload contract (ids only, strict schema).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
/** A2 (OQ-208): the live charge head a paid price-rule fixture names. */
let p1Head: string;

const NEXT_MONDAY = (() => {
  const d = new Date(Date.now() + 20 * 86_400_000);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
const dayOffset = (n: number) =>
  new Date(new Date(`${NEXT_MONDAY}T00:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);
/** A calendar date `n` days from today (UTC date; slots at 12:00 IST fall on the same date). */
const fromToday = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
let nextDay = 0;
const freshDay = () => dayOffset(nextDay++);
/** HH:MM in Asia/Kolkata (UTC+05:30) on `day`, as an ISO instant. */
const at = (day: string, hhmm: string) => {
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  return new Date(new Date(`${day}T00:00:00Z`).getTime() + (hh * 60 + mm - 330) * 60_000).toISOString();
};
const ALL_DAYS = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '06:00', closes: '22:00' }));
const ADVANCE = { advanceWindowDays: 365 };
const ACTIVE = `('held','pending_approval','confirmed')`;

let units: Record<'A-001' | 'A-002' | 'A-003' | 'A-004', string>;
let members: Record<'one' | 'two' | 'three' | 'four', string>;
let seq = 0;

const code = (res: { body: unknown }) => (res.body as { error: { code: string } }).error.code;
const KEY = () => randomUUID();
const hp = (path: string, token: string | null, body: unknown, headers: Record<string, string> = {}) =>
  h.req('post', path, { token, body, headers });
const book = (token: string, propertyId: string, body: object, key: string = KEY()) =>
  h.req('post', `/properties/${propertyId}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });

async function hashFor(amenityId: string, startsAt: string[], headCount = 1): Promise<string> {
  const r = await h.post(`/properties/${a.p1}/bookings/quote`, a.frontDesk.accessToken, {
    amenityId,
    startsAt,
    headCount,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.termsHash as string;
}

/** A staff booking body (quote, then accept its terms hash) for a member and unit. */
async function staffBody(amenityId: string, startsAt: string[], who: { member: string; unit: string }, headCount = 1) {
  return {
    amenityId,
    startsAt,
    headCount,
    acceptedTermsHash: await hashFor(amenityId, startsAt, headCount),
    memberId: who.member,
    unitId: who.unit,
  };
}
const ONE = () => ({ member: members.one, unit: units['A-001'] });

/** Creates an amenity with all-week hours 06:00 to 22:00 and returns its id. */
async function amenity(body: object): Promise<string> {
  const name = `QA ${++seq}`;
  const created = await expectStatus(
    await h.post(`/properties/${a.p1}/amenities`, a.pm.accessToken, { name, category: 'QA', limits: ADVANCE, ...body }),
    201,
  );
  await expectStatus(
    await putAmenityWrite(h, `/properties/${a.p1}/amenities/${created.id}/schedule`, a.pm.accessToken, {
      windows: ALL_DAYS,
    }),
    200,
  );
  return created.id as string;
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  const tok = a.pm.accessToken;
  const p1 = a.p1;
  p1Head = await bookingChargeHead(h, p1, a.admin.accessToken);
  await setLevels(h, p1, tok);
  await node(h, p1, tok, { name: 'Tower A' });
  await unitType(h, p1, tok, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['A-001', 'A-002', 'A-003', 'A-004'].map((c) => `${c},Flat,Tower A,,,,occupied`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${p1}/units/import`, tok, csv)).status).toBe(200);
  const ids: Record<string, string> = {};
  for (const u of await allItems(h, `/properties/${p1}/units`, tok)) ids[u.code] = u.id;
  units = { 'A-001': ids['A-001']!, 'A-002': ids['A-002']!, 'A-003': ids['A-003']!, 'A-004': ids['A-004']! };
  const member = async (name: string, mobile: string) =>
    (await expectStatus(await h.post(`/properties/${p1}/members`, tok, { name, mobile }), 201)).id as string;
  members = {
    one: await member('Member One', '+919800000101'),
    two: await member('Member Two', '+919800000102'),
    three: await member('Member Three', '+919800000103'),
    four: await member('Member Four', '+919800000104'),
  };
  const occupy = (unit: keyof typeof units, memberId: string, type: string) =>
    h.post(`/properties/${p1}/units/${units[unit]}/occupancies`, tok, {
      memberId,
      type,
      startDate: '2026-01-01',
      isPrimary: true,
    });
  expect((await occupy('A-001', members.one, 'owner')).status).toBe(201);
  expect((await occupy('A-002', members.two, 'owner')).status).toBe(201);
  expect((await occupy('A-003', members.three, 'tenant_occupant')).status).toBe(201);
  expect((await occupy('A-004', members.four, 'owner')).status).toBe(201);
  for (const id of Object.values(members)) {
    const current = await h.get(`/properties/${p1}/members/${id}`, tok);
    const changed = await h.post(`/properties/${p1}/members/${id}/status`, tok, {
      status: 'active',
      version: current.body.version,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  }
}, 300_000);

afterAll(async () => {
  await h?.close();
});

describe('AMN-02 booking mode is locked while future active bookings exist', () => {
  it('AMN-02: Given a future confirmed booking, When the manager switches exclusive to shared, Then 409 INVALID_STATE and the mode is unchanged in the database', async () => {
    const id = await amenity({ mode: 'exclusive' });
    const made = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(freshDay(), '10:00')], ONE()));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const current = await h.get(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken);
    const res = await h.patch(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken, {
      version: current.body.amenity.version,
      mode: 'shared',
      capacity: 5,
    });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('INVALID_STATE');
    const row = await h.db.superPool.query(`SELECT mode, capacity FROM bookings.amenity WHERE id = $1`, [id]);
    expect(row.rows[0].mode).toBe('exclusive');
  });

  it('AMN-02: Given the only booking was cancelled, When the manager switches mode, Then it succeeds (200)', async () => {
    const id = await amenity({ mode: 'exclusive' });
    const made = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(freshDay(), '10:00')], ONE()));
    const cancelled = await hp(
      `/properties/${a.p1}/bookings/${made.body.id}/cancel`,
      a.frontDesk.accessToken,
      { version: made.body.version, reason: 'test' },
      { 'Idempotency-Key': KEY() },
    );
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const current = await h.get(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken);
    const res = await h.patch(`/properties/${a.p1}/amenities/${id}`, a.pm.accessToken, {
      version: current.body.amenity.version,
      mode: 'shared',
      capacity: 5,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});

describe('AMN-05 eligibility by occupancy type', () => {
  it('AMN-05: Given an owners-only amenity, When a tenant_occupant unit books, Then 403 NOT_ELIGIBLE and no row; an owner unit books (201)', async () => {
    const id = await amenity({
      mode: 'exclusive',
      eligibility: {
        occupancyTypes: ['owner'],
        memberOnly: false,
        blockDefaulters: false,
        defaulterDays: 60,
        reservedPlanCodes: [],
      },
    });
    const day = freshDay();
    const refused = await book(
      a.frontDesk.accessToken,
      a.p1,
      await staffBody(id, [at(day, '10:00')], { member: members.three, unit: units['A-003'] }),
    );
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect(code(refused)).toBe('NOT_ELIGIBLE');
    const none = await h.db.superPool.query(`SELECT count(*)::int AS n FROM bookings.booking WHERE amenity_id = $1`, [
      id,
    ]);
    expect(none.rows[0].n).toBe(0);
    const ok = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(day, '10:00')], ONE()));
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });
});

describe('AMN-06 advance window, minimum notice and per-member cap', () => {
  it('AMN-06: Given a 7-day advance window, When a slot 20+ days out is booked, Then 422 OUTSIDE_BOOKING_WINDOW; a slot 3 days out is accepted', async () => {
    const id = await amenity({ mode: 'exclusive', limits: { advanceWindowDays: 7, minNoticeMinutes: 60 } });
    const far = await book(a.frontDesk.accessToken, a.p1, {
      amenityId: id,
      startsAt: [at(freshDay(), '10:00')],
      acceptedTermsHash: 'a'.repeat(64),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(far.status).toBe(422);
    expect(code(far)).toBe('OUTSIDE_BOOKING_WINDOW');
    const near = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(fromToday(3), '12:00')], ONE()));
    expect(near.status, JSON.stringify(near.body)).toBe(201);
  });

  it('AMN-06: Given a 7-day minimum notice, When a slot 2 days out is booked, Then 422 OUTSIDE_BOOKING_WINDOW; a slot 20+ days out is accepted', async () => {
    const id = await amenity({ mode: 'exclusive', limits: { advanceWindowDays: 365, minNoticeMinutes: 10080 } });
    const soon = await book(a.frontDesk.accessToken, a.p1, {
      amenityId: id,
      startsAt: [at(fromToday(2), '12:00')],
      acceptedTermsHash: 'a'.repeat(64),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(soon.status).toBe(422);
    expect(code(soon)).toBe('OUTSIDE_BOOKING_WINDOW');
    const later = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(freshDay(), '12:00')], ONE()));
    expect(later.status, JSON.stringify(later.body)).toBe(201);
  });

  it('AMN-06 / BR-BKG-04: Given a per-member cap of 1, When the same member books a second slot, Then 422 BOOKING_LIMIT_REACHED', async () => {
    const id = await amenity({ mode: 'shared', capacity: 50, limits: { ...ADVANCE, maxActivePerMember: 1 } });
    const who = { member: members.three, unit: units['A-003'] };
    const day = freshDay();
    expect((await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(day, '09:00')], who))).status).toBe(201);
    const second = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(day, '11:00')], who));
    expect(second.status).toBe(422);
    expect(code(second)).toBe('BOOKING_LIMIT_REACHED');
  });
});

describe('BR-BKG-08 later edits of hours, buffer, slot length, price and policy leave an existing booking untouched', () => {
  it('BR-BKG-08: Given a confirmed booking, When hours, slot length, buffer, price and policy are all changed, Then its stored snapshot, range and cancellation outcome are identical', async () => {
    const id = await amenity({ mode: 'exclusive' });
    const day = freshDay();
    const made = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(day, '14:00')], ONE()));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const snap = async () =>
      (
        await h.db.superPool.query(
          `SELECT terms_snapshot, starts_at, ends_at, blocked_during::text AS blocked, fee_minor::text AS fee, deposit_minor::text AS deposit, exclusive FROM bookings.booking WHERE id = $1`,
          [made.body.id],
        )
      ).rows[0];
    const before = await snap();

    const tok = a.pm.accessToken;
    const current = await h.get(`/properties/${a.p1}/amenities/${id}`, tok);
    await expectStatus(
      await h.patch(`/properties/${a.p1}/amenities/${id}`, tok, {
        version: current.body.amenity.version,
        slotMinutes: 30,
        bufferMinutes: 30,
      }),
      200,
    );
    await expectStatus(
      await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/schedule`, tok, {
        windows: [{ weekday: 1, opens: '06:00', closes: '10:00' }],
      }),
      200,
    );
    await expectStatus(
      await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/price-rules`, tok, {
        basis: 'per_slot',
        standard: '99900',
        chargeHeadId: p1Head,
      }),
      200,
    );
    await expectStatus(
      await putAmenityWrite(h, `/properties/${a.p1}/amenities/${id}/cancellation-policy`, tok, {
        tiers: [{ hoursBefore: 0, refundPercent: 0 }],
      }),
      200,
    );

    expect(await snap()).toEqual(before);
    const read = await h.get(`/properties/${a.p1}/bookings/${made.body.id}`, a.frontDesk.accessToken);
    expect(read.body).toMatchObject({ status: 'confirmed', fee: '0', deposit: '0', startsAt: at(day, '14:00') });

    const cancelled = await hp(
      `/properties/${a.p1}/bookings/${made.body.id}/cancel`,
      a.frontDesk.accessToken,
      { version: made.body.version, reason: 'edited amenity' },
      { 'Idempotency-Key': KEY() },
    );
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body).toMatchObject({ status: 'cancelled', refund: '0' });
    expect((await snap()).terms_snapshot).toEqual(before.terms_snapshot);
  });
});

describe('BKG-10 reminder offsets apply to future bookings only', () => {
  it('BKG-10: Given a booking made under 24 h and 2 h, When the offsets change to 48 h and 3 h, Then the old booking keeps its rows and a new booking gets the new offsets', async () => {
    const id = await amenity({ mode: 'shared', capacity: 50 });
    const day = freshDay();
    const old = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(day, '09:00')], ONE()));
    expect(old.status, JSON.stringify(old.body)).toBe(201);
    const offsetsOf = async (bookingId: string) =>
      (
        await h.db.superPool.query<{ offset_hours: number }>(
          `SELECT offset_hours FROM bookings.booking_reminder WHERE booking_id = $1 AND cancelled_at IS NULL ORDER BY offset_hours`,
          [bookingId],
        )
      ).rows.map((r) => r.offset_hours);
    expect(await offsetsOf(old.body.id)).toEqual([2, 24]);

    const settings = await h.get(`/properties/${a.p1}/booking-settings`, a.pm.accessToken);
    const saved = await h.patch(`/properties/${a.p1}/booking-settings`, a.pm.accessToken, {
      version: settings.body.version,
      reminderOffsetsHours: [48, 3],
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    const fresh = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(day, '11:00')], ONE()));
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(201);
    expect(await offsetsOf(old.body.id)).toEqual([2, 24]);
    expect(await offsetsOf(fresh.body.id)).toEqual([3, 48]);
  });
});

describe('@concurrency E2E-07 repeated and on an approval amenity', () => {
  it('@concurrency E2E-07: Given 3 rounds of 50 parallel requests for one exclusive slot, Then every round creates exactly one confirmed booking and 49 BOOKING_SLOT_TAKEN, and the database holds one active row', async () => {
    const id = await amenity({ mode: 'exclusive' });
    for (let round = 0; round < 3; round++) {
      const start = at(freshDay(), '15:00');
      const body = await staffBody(id, [start], ONE());
      const results = await Promise.all(Array.from({ length: 50 }, () => book(a.frontDesk.accessToken, a.p1, body)));
      const created = results.filter((r) => r.status === 201);
      expect(created, `round ${round}`).toHaveLength(1);
      expect(
        results.filter((r) => r.status === 409 && code(r) === 'BOOKING_SLOT_TAKEN'),
        `round ${round}`,
      ).toHaveLength(49);
      const rows = await h.db.superPool.query(
        `SELECT id, status FROM bookings.booking WHERE amenity_id = $1 AND starts_at = $2 AND status IN ${ACTIVE}`,
        [id, start],
      );
      expect(rows.rows).toEqual([{ id: created[0]!.body.id, status: 'confirmed' }]);
    }
  }, 240_000);

  it('@concurrency E2E-07: Given 50 parallel requests for one slot of an approval amenity, Then one booking is pending_approval and 49 are BOOKING_SLOT_TAKEN', async () => {
    const id = await amenity({ mode: 'exclusive', approvalMode: 'staff_approval' });
    const start = at(freshDay(), '16:00');
    const body = await staffBody(id, [start], ONE());
    const results = await Promise.all(Array.from({ length: 50 }, () => book(a.frontDesk.accessToken, a.p1, body)));
    const created = results.filter((r) => r.status === 201);
    expect(created).toHaveLength(1);
    expect(created[0]!.body.status).toBe('pending_approval');
    expect(results.filter((r) => r.status === 409 && code(r) === 'BOOKING_SLOT_TAKEN')).toHaveLength(49);
    const rows = await h.db.superPool.query(
      `SELECT status FROM bookings.booking WHERE amenity_id = $1 AND status IN ${ACTIVE}`,
      [id],
    );
    expect(rows.rows).toEqual([{ status: 'pending_approval' }]);
  }, 120_000);
});

describe('@concurrency BR-BKG-02 mixed head counts and overlapping multi-slot bookings never exceed capacity', () => {
  it('@concurrency BR-BKG-02: Given 30 parallel bookings of 1 to 4 heads over 1 or 2 slots on capacity 10, Then no slot ever holds more than 10 and every refusal truly did not fit', async () => {
    const CAP = 10;
    const id = await amenity({ mode: 'shared', capacity: CAP });
    const day = freshDay();
    const combos = [['09:00'], ['10:00'], ['09:00', '10:00'], ['10:00', '11:00'], ['11:00']];
    const requests: { slots: string[]; heads: number; body: Record<string, unknown> }[] = [];
    const quoted = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < 30; i++) {
      const slots = combos[i % combos.length]!;
      const heads = (i % 4) + 1;
      const k = `${slots.join('+')}#${heads}`;
      if (!quoted.has(k))
        quoted.set(
          k,
          await staffBody(
            id,
            slots.map((s) => at(day, s)),
            ONE(),
            heads,
          ),
        );
      requests.push({ slots, heads, body: quoted.get(k)! });
    }
    const results = await Promise.all(requests.map((r) => book(a.frontDesk.accessToken, a.p1, r.body)));
    for (const r of results) {
      expect([201, 422], JSON.stringify(r.body)).toContain(r.status);
      if (r.status === 422) expect(code(r)).toBe('CAPACITY_EXCEEDED');
    }
    const used = async (hhmm: string) => {
      const from = at(day, hhmm);
      const to = new Date(new Date(from).getTime() + 3_600_000).toISOString();
      const res = await h.db.superPool.query(
        `SELECT coalesce(sum(head_count), 0)::int AS n FROM bookings.booking WHERE amenity_id = $1 AND status IN ${ACTIVE} AND tstzrange(starts_at, ends_at, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)')`,
        [id, from, to],
      );
      return res.rows[0].n as number;
    };
    const perSlot: Record<string, number> = {
      '09:00': await used('09:00'),
      '10:00': await used('10:00'),
      '11:00': await used('11:00'),
    };
    for (const [slot, n] of Object.entries(perSlot)) expect(n, `slot ${slot}`).toBeLessThanOrEqual(CAP);
    // Capacity only shrinks, so a refused request must still not fit in the final state.
    results.forEach((r, i) => {
      if (r.status !== 422) return;
      const need = requests[i]!.heads;
      expect(
        requests[i]!.slots.some((s) => CAP - perSlot[s]! < need),
        `refused request ${i} would still fit`,
      ).toBe(true);
    });
    // Every accepted request is in the database, and nothing else.
    const accepted = results.filter((r) => r.status === 201).map((r) => r.body.id as string);
    const stored = await h.db.superPool.query(
      `SELECT id FROM bookings.booking WHERE amenity_id = $1 AND status IN ${ACTIVE}`,
      [id],
    );
    expect(stored.rows.map((r) => r.id).sort()).toEqual([...accepted].sort());
  }, 180_000);
});

describe('@concurrency BR-BKG-04 limits under parallel load, proven in the database', () => {
  it('@concurrency BR-BKG-04: Given a per-unit cap of 2, When 10 parallel bookings of one unit run, Then the database holds exactly 2 active bookings for the unit', async () => {
    const id = await amenity({ mode: 'shared', capacity: 50, limits: { ...ADVANCE, maxActivePerUnit: 2 } });
    const day = freshDay();
    const who = { member: members.four, unit: units['A-004'] };
    const bodies = [];
    for (let i = 0; i < 10; i++)
      bodies.push(await staffBody(id, [at(day, `${String(7 + i).padStart(2, '0')}:00`)], who));
    const results = await Promise.all(bodies.map((b) => book(a.frontDesk.accessToken, a.p1, b)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.status === 422 && code(r) === 'BOOKING_LIMIT_REACHED')).toHaveLength(8);
    const n = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM bookings.booking WHERE unit_id = $1 AND status IN ${ACTIVE}`,
      [units['A-004']],
    );
    expect(n.rows[0].n).toBe(2);
  }, 120_000);

  it('@concurrency BR-BKG-04: Given a per-member cap of 3, When 12 parallel bookings of one member run, Then the database holds exactly 3 active bookings for the member', async () => {
    const id = await amenity({ mode: 'shared', capacity: 50, limits: { ...ADVANCE, maxActivePerMember: 3 } });
    const day = freshDay();
    const who = { member: members.two, unit: units['A-002'] };
    const bodies = [];
    for (let i = 0; i < 12; i++)
      bodies.push(await staffBody(id, [at(day, `${String(6 + i).padStart(2, '0')}:00`)], who));
    const results = await Promise.all(bodies.map((b) => book(a.frontDesk.accessToken, a.p1, b)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    expect(results.filter((r) => r.status === 422 && code(r) === 'BOOKING_LIMIT_REACHED')).toHaveLength(9);
    const n = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM bookings.booking WHERE member_id = $1 AND status IN ${ACTIVE}`,
      [members.two],
    );
    expect(n.rows[0].n).toBe(3);
  }, 120_000);
});

describe('@concurrency BKG-07 / BKG-08 cancel races approve, the winner is what the database says', () => {
  it('@concurrency BKG-08: Given 5 pending bookings each cancelled and approved at once, Then per booking one request wins and the stored status, reminders and events agree with the winner', async () => {
    const id = await amenity({ mode: 'exclusive', approvalMode: 'staff_approval' });
    for (let round = 0; round < 5; round++) {
      const made = await book(a.frontDesk.accessToken, a.p1, await staffBody(id, [at(freshDay(), '10:00')], ONE()));
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const path = (action: string) => `/properties/${a.p1}/bookings/${made.body.id}/${action}`;
      const [approve, cancel] = await Promise.all([
        hp(path('approve'), a.frontDesk.accessToken, { version: made.body.version }),
        hp(
          path('cancel'),
          a.frontDesk.accessToken,
          { version: made.body.version, reason: 'race' },
          { 'Idempotency-Key': KEY() },
        ),
      ]);
      expect([approve.status, cancel.status].sort(), `round ${round}`).toEqual([200, 409]);
      const winner = approve.status === 200 ? 'confirmed' : 'cancelled';
      const row = await h.db.superPool.query(`SELECT status FROM bookings.booking WHERE id = $1`, [made.body.id]);
      expect(row.rows[0].status, `round ${round}`).toBe(winner);
      const active = await h.db.superPool.query(
        `SELECT count(*)::int AS n FROM bookings.booking_reminder WHERE booking_id = $1 AND cancelled_at IS NULL`,
        [made.body.id],
      );
      expect(active.rows[0].n, `reminders round ${round}`).toBe(winner === 'confirmed' ? 2 : 0);
      const types = (
        await h.db.superPool.query<{ type: string }>(`SELECT type FROM bookings.outbox_event WHERE aggregate_id = $1`, [
          made.body.id,
        ])
      ).rows.map((r) => r.type);
      expect(types.includes('bookings.booking.approved.v1'), `approved event round ${round}`).toBe(
        winner === 'confirmed',
      );
      expect(types.includes('bookings.booking.cancelled.v1'), `cancelled event round ${round}`).toBe(
        winner === 'cancelled',
      );
    }
  }, 120_000);
});

describe('@concurrency AMN-09 closure racing new bookings, proven in the database', () => {
  it('@concurrency AMN-09: Given a closure and 8 creates on the closed hour at once, Then the closure succeeds, no active booking remains inside it and every cancelled booking has one maintenance cancellation event', async () => {
    const id = await amenity({ mode: 'exclusive' });
    for (let round = 0; round < 3; round++) {
      const day = freshDay();
      const body = await staffBody(id, [at(day, '16:00')], ONE());
      const results = await Promise.all([
        ...Array.from({ length: 8 }, () => book(a.frontDesk.accessToken, a.p1, body)),
        h.req('post', `/properties/${a.p1}/amenities/${id}/closures`, {
          token: a.pm.accessToken,
          body: { startsAt: at(day, '15:30'), endsAt: at(day, '16:30'), reason: `Race ${round}` },
          headers: { 'Idempotency-Key': KEY() },
        }),
      ]);
      const closure = results[8]!;
      expect(closure.status, `round ${round} ${JSON.stringify(closure.body)}`).toBe(201);
      const survivors = await h.db.superPool.query(
        `SELECT count(*)::int AS n FROM bookings.booking WHERE amenity_id = $1 AND starts_at < $3::timestamptz AND ends_at > $2::timestamptz AND status IN ${ACTIVE}`,
        [id, at(day, '15:30'), at(day, '16:30')],
      );
      expect(survivors.rows[0].n, `round ${round}`).toBe(0);
      const cancelled = await h.db.superPool.query<{ id: string }>(
        `SELECT id FROM bookings.booking WHERE amenity_id = $1 AND starts_at = $2 AND status = 'cancelled' AND cancel_reason = 'maintenance'`,
        [id, at(day, '16:00')],
      );
      expect((closure.body.cancelledBookingIds as string[]).sort(), `round ${round}`).toEqual(
        cancelled.rows.map((r) => r.id).sort(),
      );
      for (const row of cancelled.rows) {
        const events = await h.db.superPool.query(
          `SELECT count(*)::int AS n FROM bookings.outbox_event WHERE aggregate_id = $1 AND type = 'bookings.booking.cancelled.v1'`,
          [row.id],
        );
        expect(events.rows[0].n, `cancel event round ${round}`).toBe(1);
      }
    }
  }, 240_000);
});

describe('ADR-0006 bookings outbox payloads: strict schema, ids only (no PII)', () => {
  it('ADR-0006 / BKG-10: Given every event the API emitted for bookings, When parsed with its strict contract schema, Then it parses with no extra keys and carries no name, mobile or free text', async () => {
    const tok = a.frontDesk.accessToken;
    const approvalId = await amenity({ mode: 'exclusive', approvalMode: 'staff_approval' });
    const courtId = await amenity({ mode: 'exclusive' });
    const day = freshDay();
    const toApprove = await book(tok, a.p1, await staffBody(approvalId, [at(day, '09:00')], ONE()));
    const toReject = await book(tok, a.p1, await staffBody(approvalId, [at(day, '11:00')], ONE()));
    const toCancel = await book(tok, a.p1, await staffBody(courtId, [at(day, '09:00')], ONE()));
    const toClose = await book(tok, a.p1, await staffBody(courtId, [at(day, '14:00')], ONE()));
    for (const r of [toApprove, toReject, toCancel, toClose]) expect(r.status, JSON.stringify(r.body)).toBe(201);
    const p = (b: string, action: string) => `/properties/${a.p1}/bookings/${b}/${action}`;
    expect((await hp(p(toApprove.body.id, 'approve'), tok, { version: toApprove.body.version })).status).toBe(200);
    expect(
      (await hp(p(toReject.body.id, 'reject'), tok, { version: toReject.body.version, reason: 'Secret reason text' }))
        .status,
    ).toBe(200);
    expect(
      (
        await hp(
          p(toCancel.body.id, 'cancel'),
          tok,
          { version: toCancel.body.version, reason: 'Private cancel note' },
          { 'Idempotency-Key': KEY() },
        )
      ).status,
    ).toBe(200);
    const closed = await h.req('post', `/properties/${a.p1}/amenities/${courtId}/closures`, {
      token: a.pm.accessToken,
      body: { startsAt: at(day, '13:30'), endsAt: at(day, '14:30'), reason: 'Private closure note' },
      headers: { 'Idempotency-Key': KEY() },
    });
    expect(closed.status, JSON.stringify(closed.body)).toBe(201);

    const rows = await h.db.superPool.query<{ type: string; payload: Record<string, unknown> }>(
      `SELECT type, payload FROM bookings.outbox_event WHERE tenant_id = $1`,
      [a.tenantId],
    );
    const types = new Set(rows.rows.map((r) => r.type));
    for (const expected of [
      'bookings.booking.created.v1',
      'bookings.booking.confirmed.v1',
      'bookings.booking.pending-approval.v1',
      'bookings.booking.approved.v1',
      'bookings.booking.rejected.v1',
      'bookings.booking.cancelled.v1',
      'bookings.amenity.closed.v1',
    ]) {
      expect(types.has(expected), `${expected} was emitted`).toBe(true);
    }
    for (const row of rows.rows) {
      const schema = BOOKINGS_EVENT_SCHEMAS[row.type];
      expect(schema, `${row.type} has a contract schema`).toBeDefined();
      const strict = (
        schema as unknown as { strict: () => { safeParse: (v: unknown) => { success: boolean; error?: unknown } } }
      ).strict();
      const parsed = strict.safeParse(row.payload);
      expect(parsed.success, `${row.type}: ${JSON.stringify(row.payload)} ${JSON.stringify(parsed.error)}`).toBe(true);
      const text = JSON.stringify(row.payload);
      expect(text).not.toMatch(/Member (One|Two|Three|Four)|\+91\d|@|Secret reason|Private (cancel|closure)/);
    }
  }, 120_000);
});
