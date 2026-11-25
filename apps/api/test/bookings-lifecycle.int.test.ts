import { V1_ROUTES } from '@propsquare/contracts';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, switchTo, type TenantWorld, type World } from './support/world';
import { amenityVersion, putAmenityWrite } from './support/amenity';

/**
 * I3 slice 4: booking lifecycle (BKG-07 approve and reject, BKG-08 cancel with refund, BKG-09 lists, BKG-10
 * reminders voided, BKG-11 attendance behind `bkg.attendance`, AMN-09 maintenance closure). Every endpoint has
 * happy path, validation, permission, tenant and property isolation cases, and the concurrency cases race a
 * consumer cancel with a staff approve and a closure with a new booking.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

const NEXT_MONDAY = (() => {
  const d = new Date(Date.now() + 40 * 86_400_000);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
const dayOffset = (n: number) =>
  new Date(new Date(`${NEXT_MONDAY}T00:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);
/** Each test takes a fresh day so that bookings and closures of one test never touch another's. */
let nextDay = 0;
const freshDay = () => dayOffset(nextDay++);
/** HH:MM in Asia/Kolkata (UTC+05:30) on `day`, as an ISO instant. */
const at = (day: string, hhmm: string) => {
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  return new Date(new Date(`${day}T00:00:00Z`).getTime() + (hh * 60 + mm - 330) * 60_000).toISOString();
};
const ALL_DAYS = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '06:00', closes: '22:00' }));
const ADVANCE = { advanceWindowDays: 365 };

const MEMBER_ONE_MOBILE = '+919800000101';
const MEMBER_TWO_MOBILE = '+919800000111';
const CONSUMER_MOBILE = '+919800000301';

let amenities: Record<'court' | 'approval' | 'pool' | 'closable', string>;
let members: Record<'one' | 'two', string>;
let units: Record<'A-001' | 'A-002' | 'A-003', string>;
let consumerToken: string;

const code = (res: { body: unknown }) => (res.body as { error: { code: string } }).error.code;
const KEY = () => randomUUID();
/** POST with optional headers (the harness post takes none). */
const hp = (path: string, token: string | null, body: unknown, headers: Record<string, string> = {}) =>
  h.req('post', path, { token, body, headers });

/** A booking POST with its own Idempotency-Key (a fresh key unless one is given). */
const book = (token: string, propertyId: string, body: object, key: string = KEY()) =>
  h.req('post', `/properties/${propertyId}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });

const bookingPath = (bookingId: string, action = '') =>
  `/properties/${a.p1}/bookings/${bookingId}${action ? `/${action}` : ''}`;

/** Staff books a free slot for member one in unit A-001. Returns the 201 body. */
async function staffBooking(amenityId: string, startsAt: string[], extra: Record<string, unknown> = {}) {
  const token = a.frontDesk.accessToken;
  const hash = (
    await hp(`/properties/${a.p1}/bookings/quote`, token, {
      amenityId,
      startsAt,
      headCount: (extra.headCount as number) ?? 1,
    })
  ).body.termsHash as string;
  const res = await book(token, a.p1, {
    amenityId,
    startsAt,
    acceptedTermsHash: hash,
    memberId: members.one,
    unitId: units['A-001'],
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number; status: string };
}

/** The consumer books a slot of its own unit (A-003). */
async function consumerBooking(amenityId: string, startsAt: string[]) {
  const hash = (await hp(`/properties/${a.p1}/bookings/quote`, consumerToken, { amenityId, startsAt, headCount: 1 }))
    .body.termsHash as string;
  const res = await book(consumerToken, a.p1, { amenityId, startsAt, acceptedTermsHash: hash, unitId: units['A-003'] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; version: number; status: string };
}

const outboxTypes = async (aggregateId: string) =>
  (
    await h.db.superPool.query<{ type: string }>(
      `SELECT type FROM bookings.outbox_event WHERE aggregate_id = $1 ORDER BY occurred_at, type`,
      [aggregateId],
    )
  ).rows.map((r) => r.type);

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  const tok = a.pm.accessToken;
  const p1 = a.p1;

  const make = async (name: string, body: object) =>
    (await expectStatus(await hp(`/properties/${p1}/amenities`, tok, { name, category: 'Test', ...body }), 201))
      .id as string;
  amenities = {
    court: await make('Court', { mode: 'exclusive', limits: ADVANCE }),
    approval: await make('Party Hall', { mode: 'exclusive', approvalMode: 'staff_approval', limits: ADVANCE }),
    pool: await make('Pool', { mode: 'shared', capacity: 20, limits: ADVANCE }),
    closable: await make('Tennis', { mode: 'exclusive', limits: ADVANCE }),
  };
  for (const id of Object.values(amenities)) {
    await expectStatus(
      await putAmenityWrite(h, `/properties/${p1}/amenities/${id}/schedule`, tok, { windows: ALL_DAYS }),
      200,
    );
  }

  await setLevels(h, p1, tok);
  await node(h, p1, tok, { name: 'Tower A' });
  await unitType(h, p1, tok, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      'A-001,Flat,Tower A,,,,occupied',
      'A-002,Flat,Tower A,,,,occupied',
      'A-003,Flat,Tower A,,,,occupied',
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${p1}/units/import`, tok, csv)).status).toBe(200);
  const unitIds: Record<string, string> = {};
  for (const u of await allItems(h, `/properties/${p1}/units`, tok)) unitIds[u.code] = u.id;
  units = { 'A-001': unitIds['A-001']!, 'A-002': unitIds['A-002']!, 'A-003': unitIds['A-003']! };

  const member = async (name: string, mobile: string | null) =>
    (await expectStatus(await hp(`/properties/${p1}/members`, tok, { name, mobile }), 201)).id as string;
  members = { one: await member('Member One', MEMBER_ONE_MOBILE), two: await member('Member Two', MEMBER_TWO_MOBILE) };
  const occupy = (unit: keyof typeof units, memberId: string) =>
    hp(`/properties/${p1}/units/${units[unit]}/occupancies`, tok, {
      memberId,
      type: 'owner',
      startDate: '2026-01-01',
      isPrimary: true,
    });
  expect((await occupy('A-001', members.one)).status).toBe(201);
  expect((await occupy('A-002', members.two)).status).toBe(201);
  const setStatus = async (memberId: string, status: string) => {
    const current = await h.get(`/properties/${p1}/members/${memberId}`, tok);
    const changed = await hp(`/properties/${p1}/members/${memberId}/status`, tok, {
      status,
      version: current.body.version,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  };
  for (const id of Object.values(members)) await setStatus(id, 'active');

  const csvConsumer =
    [
      'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary',
      `Consumer Resident,${CONSUMER_MOBILE},,en,,A-003,owner,2026-01-01,,yes`,
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${p1}/members/import?invite=true`, tok, csvConsumer)).status).toBe(200);
  expect(await drainMemberInvitations(h)).toBe(1);
  const accepted = await acceptInviteRaw(h, CONSUMER_MOBILE, { displayName: 'Consumer Resident' });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  consumerToken = await switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: p1 });
}, 300_000);

afterAll(async () => {
  await h?.close();
});

describe('BKG-07 approve and reject (booking:update; front desk allowed, OQ-38)', () => {
  it('BKG-07: front desk approves a pending booking; it is confirmed with version 2 and an approved event follows', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    expect(pending.status).toBe('pending_approval');
    const res = await hp(bookingPath(pending.id, 'approve'), a.frontDesk.accessToken, { version: pending.version });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id: pending.id, status: 'confirmed', version: 2 });
    expect(await outboxTypes(pending.id)).toContain('bookings.booking.approved.v1');
    const audit = await h.db.superPool.query(
      `SELECT action FROM audit.audit_log WHERE entity_id = $1 AND action = 'bookings.booking.approved'`,
      [pending.id],
    );
    expect(audit.rows).toHaveLength(1);
  });

  it('BKG-10: approving a pending booking schedules its 24 h and 2 h reminders', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '11:00')]);
    expect(
      (await hp(bookingPath(pending.id, 'approve'), a.frontDesk.accessToken, { version: pending.version })).status,
    ).toBe(200);
    const rows = await h.db.superPool.query<{ offset_hours: number }>(
      `SELECT offset_hours FROM bookings.booking_reminder WHERE booking_id = $1 AND cancelled_at IS NULL ORDER BY offset_hours`,
      [pending.id],
    );
    expect(rows.rows.map((r) => r.offset_hours)).toEqual([2, 24]);
  });

  it('BKG-07: approving with a stale version is 409 VERSION_CONFLICT', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    const res = await hp(bookingPath(pending.id, 'approve'), a.frontDesk.accessToken, { version: pending.version + 5 });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('VERSION_CONFLICT');
  });

  it('BKG-07: approving a confirmed booking is 409 INVALID_STATE', async () => {
    const day = freshDay();
    const confirmed = await staffBooking(amenities.court, [at(day, '10:00')]);
    const res = await hp(bookingPath(confirmed.id, 'approve'), a.frontDesk.accessToken, { version: confirmed.version });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('INVALID_STATE');
  });

  it('BKG-07: approve without a version is 400 VALIDATION_FAILED', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    const res = await hp(bookingPath(pending.id, 'approve'), a.frontDesk.accessToken, {});
    expect(res.status).toBe(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
  });

  it('BKG-07: rejecting without a reason is 400 VALIDATION_FAILED on reason', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    const res = await hp(bookingPath(pending.id, 'reject'), a.frontDesk.accessToken, {
      version: pending.version,
      reason: '  ',
    });
    expect(res.status).toBe(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
  });

  it('BKG-07: rejecting with a reason ends the booking as rejected and frees the slot for another booking', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    const res = await hp(bookingPath(pending.id, 'reject'), a.frontDesk.accessToken, {
      version: pending.version,
      reason: 'Hall needed for repairs',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'rejected', version: 2, decisionReason: 'Hall needed for repairs' });
    const next = await staffBooking(amenities.approval, [at(day, '10:00')]);
    expect(next.status).toBe('pending_approval');
  });

  it('BKG-07 / permission: a consumer cannot approve (403 FORBIDDEN)', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    const res = await hp(bookingPath(pending.id, 'approve'), consumerToken, { version: pending.version });
    expect(res.status).toBe(403);
  });

  it('BKG-07 / permission: an accountant and an auditor cannot approve (403 FORBIDDEN)', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    expect(
      (await hp(bookingPath(pending.id, 'approve'), a.accountant.accessToken, { version: pending.version })).status,
    ).toBe(403);
    expect(
      (await hp(bookingPath(pending.id, 'approve'), a.auditor.accessToken, { version: pending.version })).status,
    ).toBe(403);
  });

  it('NFR-08: another tenant cannot approve a booking of alpha (404)', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    const res = await hp(`/properties/${a.p1}/bookings/${pending.id}/approve`, b.frontDesk.accessToken, {
      version: pending.version,
    });
    expect(res.status).toBe(404);
  });
});

describe('BKG-08 cancellation by consumer or staff (booking:delete), refund recorded, reminders voided', () => {
  it('BKG-08: the consumer cancels its own confirmed booking; the booking is cancelled and the refund is recorded as 0 (free)', async () => {
    const day = freshDay();
    const own = await consumerBooking(amenities.court, [at(day, '12:00')]);
    const res = await hp(
      bookingPath(own.id, 'cancel'),
      consumerToken,
      { version: own.version, reason: 'Plans changed' },
      { 'Idempotency-Key': KEY() },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: 'cancelled',
      refund: '0',
      version: 2,
      cancelInitiator: 'consumer',
      cancelReason: 'Plans changed',
    });
    expect(await outboxTypes(own.id)).toContain('bookings.booking.cancelled.v1');
  });

  it('BKG-08: cancelling voids the future reminder rows of the booking', async () => {
    const day = freshDay();
    const own = await consumerBooking(amenities.court, [at(day, '13:00')]);
    const before = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM bookings.booking_reminder WHERE booking_id = $1 AND cancelled_at IS NULL`,
      [own.id],
    );
    expect(before.rows[0].n).toBeGreaterThan(0);
    expect(
      (await hp(bookingPath(own.id, 'cancel'), consumerToken, { version: own.version }, { 'Idempotency-Key': KEY() }))
        .status,
    ).toBe(200);
    const after = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM bookings.booking_reminder WHERE booking_id = $1 AND cancelled_at IS NULL`,
      [own.id],
    );
    expect(after.rows[0].n).toBe(0);
  });

  it('BKG-08 / OQ-10: a pending approval booking can be cancelled by staff with a reason', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    const res = await hp(
      bookingPath(pending.id, 'cancel'),
      a.frontDesk.accessToken,
      { version: pending.version, reason: 'Member asked' },
      { 'Idempotency-Key': KEY() },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'cancelled', cancelInitiator: 'staff', cancelReason: 'Member asked' });
  });

  it('BKG-08: staff cancel without a reason is 400 VALIDATION_FAILED', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '10:00')]);
    const res = await hp(
      bookingPath(own.id, 'cancel'),
      a.frontDesk.accessToken,
      { version: own.version },
      { 'Idempotency-Key': KEY() },
    );
    expect(res.status).toBe(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
  });

  it('BKG-08: cancelling a cancelled booking is 409 INVALID_STATE', async () => {
    const day = freshDay();
    const own = await consumerBooking(amenities.court, [at(day, '14:00')]);
    expect(
      (await hp(bookingPath(own.id, 'cancel'), consumerToken, { version: own.version }, { 'Idempotency-Key': KEY() }))
        .status,
    ).toBe(200);
    const again = await hp(
      bookingPath(own.id, 'cancel'),
      a.frontDesk.accessToken,
      { version: 2, reason: 'again' },
      { 'Idempotency-Key': KEY() },
    );
    expect(again.status).toBe(409);
    expect(code(again)).toBe('INVALID_STATE');
  });

  it('BKG-08: a cancellation with a stale version is 409 VERSION_CONFLICT', async () => {
    const day = freshDay();
    const own = await consumerBooking(amenities.court, [at(day, '15:00')]);
    const res = await hp(
      bookingPath(own.id, 'cancel'),
      consumerToken,
      { version: own.version + 3 },
      { 'Idempotency-Key': KEY() },
    );
    expect(res.status).toBe(409);
    expect(code(res)).toBe('VERSION_CONFLICT');
  });

  it('ADR-0007: a cancellation without an Idempotency-Key is 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const day = freshDay();
    const own = await consumerBooking(amenities.court, [at(day, '16:00')]);
    const res = await hp(bookingPath(own.id, 'cancel'), consumerToken, { version: own.version });
    expect(res.status).toBe(400);
    expect(code(res)).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('ADR-0007: repeating a cancellation with the same key returns the first response and writes one event', async () => {
    const day = freshDay();
    const own = await consumerBooking(amenities.court, [at(day, '17:00')]);
    const key = KEY();
    const first = await hp(
      bookingPath(own.id, 'cancel'),
      consumerToken,
      { version: own.version, reason: 'once' },
      { 'Idempotency-Key': key },
    );
    const replay = await hp(
      bookingPath(own.id, 'cancel'),
      consumerToken,
      { version: own.version, reason: 'once' },
      { 'Idempotency-Key': key },
    );
    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    const cancelled = (await outboxTypes(own.id)).filter((t) => t === 'bookings.booking.cancelled.v1');
    expect(cancelled).toHaveLength(1);
  });

  it('BR-BKG-08: the cancellation tiers are snapshotted at creation; a later policy edit does not change the stored snapshot', async () => {
    const day = freshDay();
    const own = await consumerBooking(amenities.court, [at(day, '18:00')]);
    const policy = await putAmenityWrite(
      h,
      `/properties/${a.p1}/amenities/${amenities.court}/cancellation-policy`,
      a.pm.accessToken,
      {
        tiers: [{ hoursBefore: 0, refundPercent: 0 }],
      },
    );
    expect(policy.status).toBe(200);
    const snap = await h.db.superPool.query<{ tiers: unknown }>(
      `SELECT terms_snapshot->'cancellationTiers' AS tiers FROM bookings.booking WHERE id = $1`,
      [own.id],
    );
    expect(snap.rows[0]!.tiers).toEqual([
      { hoursBefore: 24, refundPercent: 100 },
      { hoursBefore: 0, refundPercent: 0 },
    ]);
  });

  it('BKG-08 / permission: a consumer cannot cancel another member’s booking (404)', async () => {
    const day = freshDay();
    const other = await staffBooking(amenities.court, [at(day, '19:00')]);
    const res = await hp(
      bookingPath(other.id, 'cancel'),
      consumerToken,
      { version: other.version },
      { 'Idempotency-Key': KEY() },
    );
    expect(res.status).toBe(404);
  });

  it('BKG-08 / permission: an accountant cannot cancel (403 FORBIDDEN)', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '20:00')]);
    const res = await hp(
      bookingPath(own.id, 'cancel'),
      a.accountant.accessToken,
      { version: own.version, reason: 'x' },
      { 'Idempotency-Key': KEY() },
    );
    expect(res.status).toBe(403);
  });

  it('NFR-08: beta staff cannot cancel an alpha booking (404)', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '21:00')]);
    const res = await hp(
      `/properties/${a.p1}/bookings/${own.id}/cancel`,
      b.frontDesk.accessToken,
      { version: own.version, reason: 'x' },
      { 'Idempotency-Key': KEY() },
    );
    expect(res.status).toBe(404);
  });
});

describe('AMN-09 maintenance closure (amenity:update; idempotent; one event per cancelled booking)', () => {
  const close = (amenityId: string, body: object, key: string = KEY(), token = a.pm.accessToken) =>
    h.req('post', `/properties/${a.p1}/amenities/${amenityId}/closures`, {
      token,
      body,
      headers: { 'Idempotency-Key': key },
    });

  it('AMN-09: a closure cancels exactly the bookings that overlap the period and none outside it', async () => {
    const day = freshDay();
    const before = await staffBooking(amenities.closable, [at(day, '09:00')]);
    const during = await staffBooking(amenities.closable, [at(day, '10:00')]);
    const after = await staffBooking(amenities.closable, [at(day, '14:00')]);
    const res = await close(amenities.closable, {
      startsAt: at(day, '10:30'),
      endsAt: at(day, '11:30'),
      reason: 'Resurfacing',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.cancelledBookingIds).toEqual([during.id]);
    expect(res.body.blackout).toMatchObject({ closure: true, reason: 'Resurfacing' });
    const states = await h.db.superPool.query<{
      id: string;
      status: string;
      refund_minor: string;
      cancel_reason: string;
    }>(
      `SELECT id, status, refund_minor::text, cancel_reason FROM bookings.booking WHERE id = ANY($1::uuid[]) ORDER BY starts_at`,
      [[before.id, during.id, after.id]],
    );
    const byId = Object.fromEntries(states.rows.map((r) => [r.id, r]));
    expect(byId[before.id]!.status).toBe('confirmed');
    expect(byId[after.id]!.status).toBe('confirmed');
    expect(byId[during.id]).toMatchObject({ status: 'cancelled', refund_minor: '0', cancel_reason: 'maintenance' });
  });

  it('AMN-09: each affected booking gets one cancellation event and the closure one amenity.closed event', async () => {
    const day = freshDay();
    const x = await staffBooking(amenities.closable, [at(day, '09:00')]);
    const y = await staffBooking(amenities.closable, [at(day, '10:00')]);
    const res = await close(amenities.closable, {
      startsAt: at(day, '08:00'),
      endsAt: at(day, '11:00'),
      reason: 'Repairs',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.cancelledBookingIds.sort()).toEqual([x.id, y.id].sort());
    expect(await outboxTypes(x.id)).toContain('bookings.booking.cancelled.v1');
    expect(await outboxTypes(y.id)).toContain('bookings.booking.cancelled.v1');
    const closed = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM bookings.outbox_event WHERE type = 'bookings.amenity.closed.v1' AND aggregate_id = $1`,
      [res.body.blackout.id],
    );
    expect(closed.rows[0].n).toBe(1);
  });

  it('AMN-09: the closed period is unavailable to a new booking (422 SLOT_UNAVAILABLE)', async () => {
    const day = freshDay();
    expect(
      (await close(amenities.closable, { startsAt: at(day, '08:00'), endsAt: at(day, '09:00'), reason: 'Painting' }))
        .status,
    ).toBe(201);
    // Availability is decided before the terms check, so a closed slot answers 422 whatever the terms hash.
    const token = a.frontDesk.accessToken;
    const res = await book(token, a.p1, {
      amenityId: amenities.closable,
      startsAt: [at(day, '08:00')],
      acceptedTermsHash: 'a'.repeat(64),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(res.status).toBe(422);
    expect(code(res)).toBe('SLOT_UNAVAILABLE');
  });

  it('AMN-09: a closure is idempotent: the same key returns the first answer and creates one blackout', async () => {
    const day = freshDay();
    const key = KEY();
    const first = await close(
      amenities.closable,
      { startsAt: at(day, '12:00'), endsAt: at(day, '13:00'), reason: 'Lines' },
      key,
    );
    const replay = await close(
      amenities.closable,
      { startsAt: at(day, '12:00'), endsAt: at(day, '13:00'), reason: 'Lines' },
      key,
    );
    expect(first.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    const rows = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM bookings.amenity_blackout WHERE amenity_id = $1 AND closure AND lower(period) = $2::timestamptz`,
      [amenities.closable, at(day, '12:00')],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it('AMN-09: a closure that ends before it starts is 400 VALIDATION_FAILED', async () => {
    const day = freshDay();
    const res = await close(amenities.closable, { startsAt: at(day, '13:00'), endsAt: at(day, '12:00'), reason: 'x' });
    expect(res.status).toBe(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
  });

  it('AMN-09: a closure that starts in the past is 400 VALIDATION_FAILED', async () => {
    const res = await close(amenities.closable, {
      startsAt: '2020-01-06T04:00:00Z',
      endsAt: '2020-01-06T05:00:00Z',
      reason: 'x',
    });
    expect(res.status).toBe(400);
    expect(code(res)).toBe('VALIDATION_FAILED');
  });

  it('AMN-09 / permission: the front desk cannot close an amenity (403)', async () => {
    const day = freshDay();
    const res = await close(
      amenities.closable,
      { startsAt: at(day, '08:00'), endsAt: at(day, '09:00'), reason: 'x' },
      KEY(),
      a.frontDesk.accessToken,
    );
    expect(res.status).toBe(403);
  });

  it('AMN-09 / permission: a consumer cannot close an amenity (403)', async () => {
    const day = freshDay();
    const res = await close(
      amenities.closable,
      { startsAt: at(day, '08:00'), endsAt: at(day, '09:00'), reason: 'x' },
      KEY(),
      consumerToken,
    );
    expect(res.status).toBe(403);
  });

  it('@concurrency AMN-09: a closure racing new bookings on the closed period leaves no booking inside the closure', async () => {
    const day = freshDay();
    const token = a.frontDesk.accessToken;
    const hash = (
      await hp(`/properties/${a.p1}/bookings/quote`, token, {
        amenityId: amenities.closable,
        startsAt: [at(day, '16:00')],
        headCount: 1,
      })
    ).body.termsHash as string;
    const body = {
      amenityId: amenities.closable,
      startsAt: [at(day, '16:00')],
      acceptedTermsHash: hash,
      memberId: members.one,
      unitId: units['A-001'],
    };
    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => book(token, a.p1, body)),
      close(amenities.closable, { startsAt: at(day, '15:30'), endsAt: at(day, '16:30'), reason: 'Race' }),
    ]);
    for (const r of results) expect([200, 201, 409, 422]).toContain(r.status);
    const survivors = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM bookings.booking WHERE amenity_id = $1 AND starts_at < $3::timestamptz AND ends_at > $2::timestamptz AND status IN ('held','pending_approval','confirmed')`,
      [amenities.closable, at(day, '15:30'), at(day, '16:30')],
    );
    expect(survivors.rows[0].n).toBe(0);
  }, 120_000);
});

describe('@concurrency BKG-07 / BKG-08 a consumer cancel races a staff approve on the same booking', () => {
  it('@concurrency BKG-08: a consumer cancel and a staff approve of one pending booking: exactly one wins, the other is 409', async () => {
    const day = freshDay();
    const pending = await consumerBooking(amenities.approval, [at(day, '10:00')]);
    const [approve, cancel] = await Promise.all([
      hp(bookingPath(pending.id, 'approve'), a.frontDesk.accessToken, { version: pending.version }),
      hp(
        bookingPath(pending.id, 'cancel'),
        consumerToken,
        { version: pending.version, reason: 'race' },
        { 'Idempotency-Key': KEY() },
      ),
    ]);
    const statuses = [approve.status, cancel.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = approve.status === 409 ? approve : cancel;
    expect(['VERSION_CONFLICT', 'INVALID_STATE']).toContain(code(loser));
    const row = await h.db.superPool.query<{ status: string }>(`SELECT status FROM bookings.booking WHERE id = $1`, [
      pending.id,
    ]);
    expect(['confirmed', 'cancelled']).toContain(row.rows[0]!.status);
  });
});

describe('BKG-11 attendance (check-in, complete, no-show) behind the bkg.attendance flag', () => {
  const setFlag = (enabled: boolean) =>
    h.put('/platform/feature-flags', w.platformToken, { key: 'bkg.attendance', enabled, tenantId: a.tenantId });
  /** Moves a booking to the past (test setup only): its start is two hours ago, so the no-show grace has elapsed. */
  const backInTime = (bookingId: string) =>
    h.db.superPool.query(
      `UPDATE bookings.booking SET starts_at = now() - interval '2 hours', ends_at = now() - interval '1 hour',
         blocked_during = tstzrange(now() - interval '2 hours', now() - interval '1 hour', '[)')
       WHERE id = $1`,
      [bookingId],
    );

  it('BKG-11: with the flag off, check-in is 404 FEATURE_DISABLED', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '10:00')]);
    expect((await setFlag(false)).status).toBe(200);
    try {
      const res = await hp(bookingPath(own.id, 'check-in'), a.frontDesk.accessToken, { version: own.version });
      expect(res.status).toBe(404);
      expect(code(res)).toBe('FEATURE_DISABLED');
    } finally {
      await setFlag(true);
    }
  });

  it('BKG-11: front desk checks in a confirmed booking (checked_in, version 2) and completes it after a check-in', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '10:00')]);
    const checkIn = await hp(bookingPath(own.id, 'check-in'), a.frontDesk.accessToken, { version: own.version });
    expect(checkIn.status, JSON.stringify(checkIn.body)).toBe(200);
    expect(checkIn.body).toMatchObject({ status: 'checked_in', version: 2 });
    const complete = await hp(bookingPath(own.id, 'complete'), a.frontDesk.accessToken, { version: 2 });
    expect(complete.status, JSON.stringify(complete.body)).toBe(200);
    expect(complete.body).toMatchObject({ status: 'completed', version: 3 });
    expect(await outboxTypes(own.id)).toEqual(
      expect.arrayContaining(['bookings.booking.checked-in.v1', 'bookings.booking.completed.v1']),
    );
  });

  it('BKG-11: completing a confirmed booking that never checked in is 409 INVALID_STATE', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '11:00')]);
    const res = await hp(bookingPath(own.id, 'complete'), a.frontDesk.accessToken, { version: own.version });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('INVALID_STATE');
  });

  it('BKG-11: a no-show before the grace period has passed is 409 INVALID_STATE', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '12:00')]);
    const res = await hp(bookingPath(own.id, 'no-show'), a.frontDesk.accessToken, { version: own.version });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('INVALID_STATE');
  });

  it('BKG-11: a no-show after the grace period is recorded (no_show)', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '13:00')]);
    await backInTime(own.id);
    const res = await hp(bookingPath(own.id, 'no-show'), a.frontDesk.accessToken, { version: own.version });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'no_show', version: 2 });
  });

  it('BKG-11 / permission: a consumer cannot check in its own booking (403)', async () => {
    const day = freshDay();
    const own = await consumerBooking(amenities.court, [at(day, '14:00')]);
    const res = await hp(bookingPath(own.id, 'check-in'), consumerToken, { version: own.version });
    expect(res.status).toBe(403);
  });
});

describe('BKG-09 staff calendar and daily list with the lifecycle states', () => {
  it('BKG-09: the staff list filters by status (cancelled) and the property-local date range', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '09:00')]);
    expect(
      (
        await hp(
          bookingPath(own.id, 'cancel'),
          a.frontDesk.accessToken,
          { version: own.version, reason: 'list' },
          { 'Idempotency-Key': KEY() },
        )
      ).status,
    ).toBe(200);
    const res = await h.get(`/properties/${a.p1}/bookings`, a.frontDesk.accessToken, {
      amenityId: amenities.court,
      from: day,
      to: day,
      status: 'cancelled',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([own.id]);
    expect(res.body.items[0]).toMatchObject({ status: 'cancelled', cancelInitiator: 'staff', cancelReason: 'list' });
  });

  it('BKG-09: the consumer list shows its cancelled booking with the refund and reason it recorded', async () => {
    const day = freshDay();
    const own = await consumerBooking(amenities.court, [at(day, '10:00')]);
    expect(
      (
        await hp(
          bookingPath(own.id, 'cancel'),
          consumerToken,
          { version: own.version, reason: 'mine' },
          { 'Idempotency-Key': KEY() },
        )
      ).status,
    ).toBe(200);
    const mine = await h.get(`/properties/${a.p1}/bookings`, consumerToken, { limit: 200 });
    const item = mine.body.items.find((i: { id: string }) => i.id === own.id);
    expect(item).toMatchObject({ status: 'cancelled', refund: '0', cancelReason: 'mine' });
  });
});

it('BKG-09 / permission: an accountant and an auditor read the calendar (200) and cannot change a booking', async () => {
  const day = freshDay();
  const own = await staffBooking(amenities.court, [at(day, '09:00')]);
  for (const token of [a.accountant.accessToken, a.auditor.accessToken]) {
    const list = await h.get(`/properties/${a.p1}/bookings`, token, { amenityId: amenities.court, from: day, to: day });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(own.id);
  }
  expect((await hp(bookingPath(own.id, 'check-in'), a.auditor.accessToken, { version: own.version })).status).toBe(403);
});

describe('NFR-08 I3 lifecycle endpoints: other tenants and other properties get 404', () => {
  it('NFR-08: beta staff cannot check in or complete an alpha booking (404)', async () => {
    const day = freshDay();
    const own = await staffBooking(amenities.court, [at(day, '10:00')]);
    expect((await hp(bookingPath(own.id, 'check-in'), b.frontDesk.accessToken, { version: own.version })).status).toBe(
      404,
    );
    expect((await hp(bookingPath(own.id, 'complete'), b.frontDesk.accessToken, { version: own.version })).status).toBe(
      404,
    );
    expect((await hp(bookingPath(own.id, 'no-show'), b.frontDesk.accessToken, { version: own.version })).status).toBe(
      404,
    );
  });

  it('NFR-08: a manager of another property cannot close an amenity of Green Meadows (404)', async () => {
    const res = await h.req('post', `/properties/${a.p1}/amenities/${amenities.closable}/closures`, {
      token: a.pm2.accessToken,
      body: { startsAt: '2030-01-07T03:30:00Z', endsAt: '2030-01-07T04:30:00Z', reason: 'x' },
      headers: { 'Idempotency-Key': KEY() },
    });
    expect(res.status).toBe(404);
  });
});

describe('@concurrency B2 pool headroom: more parallel writes and denials than pool connections', () => {
  // Pool max is 10 (DATABASE_POOL_MAX default). Each request holds one connection for its unit of work, so 25 at once
  // only complete if no request waits for a second connection while holding its first (Given/When/Then below).
  it('@concurrency B2: Given 25 consumer bookings of distinct slots, When the consumer cancels all 25 at once, Then every cancel is 200 and all 25 are cancelled', async () => {
    const dayA = freshDay();
    const dayB = freshDay();
    const slots = [
      ...Array.from({ length: 13 }, (_, i) => at(dayA, `${String(7 + i).padStart(2, '0')}:00`)),
      ...Array.from({ length: 12 }, (_, i) => at(dayB, `${String(7 + i).padStart(2, '0')}:00`)),
    ];
    const bookings: { id: string; version: number }[] = [];
    for (const slot of slots) bookings.push(await consumerBooking(amenities.court, [slot]));
    const results = await Promise.all(
      bookings.map((bk) =>
        hp(
          bookingPath(bk.id, 'cancel'),
          consumerToken,
          { version: bk.version, reason: 'pool' },
          { 'Idempotency-Key': KEY() },
        ),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(25).fill(200));
    const rows = await h.db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM bookings.booking WHERE id = ANY($1::uuid[]) AND status = 'cancelled'`,
      [bookings.map((x) => x.id)],
    );
    expect(rows.rows[0]!.n).toBe(25);
  }, 120_000);

  it('@concurrency B2: Given one booking of another resident, When 25 parallel cancels by the consumer are denied, Then every one is 404 NOT_FOUND and the booking is unchanged', async () => {
    const day = freshDay();
    const other = await staffBooking(amenities.court, [at(day, '20:00')]);
    const results = await Promise.all(
      Array.from({ length: 25 }, () =>
        hp(
          bookingPath(other.id, 'cancel'),
          consumerToken,
          { version: other.version, reason: 'denied' },
          { 'Idempotency-Key': KEY() },
        ),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(Array(25).fill(404));
    expect(new Set(results.map((r) => code(r)))).toEqual(new Set(['NOT_FOUND']));
    const row = await h.db.superPool.query<{ status: string; version: number }>(
      `SELECT status, version FROM bookings.booking WHERE id = $1`,
      [other.id],
    );
    expect(row.rows[0]).toEqual({ status: 'confirmed', version: other.version });
  }, 120_000);
});

describe('OQ-52 (B1) checked_in blocks its slot, capacity, mode, limits and closures', () => {
  let limitAmenity: string;
  let modeAmenity: string;
  let closureAmenity: string;
  let poolAmenity: string;
  let raceAmenity: string;
  let tennisAmenity: string;

  const tok = () => a.pm.accessToken;
  const checkIn = (bookingId: string, version: number) =>
    hp(bookingPath(bookingId, 'check-in'), a.frontDesk.accessToken, { version });
  const complete = (bookingId: string, version: number) =>
    hp(bookingPath(bookingId, 'complete'), a.frontDesk.accessToken, { version });
  const current = async (bookingId: string) =>
    (
      await h.db.superPool.query<{ status: string; version: number }>(
        `SELECT status, version FROM bookings.booking WHERE id = $1`,
        [bookingId],
      )
    ).rows[0]!;
  const freeAt = async (amenityId: string, day: string, hhmm: string) => {
    const avail = await h.get(`/properties/${a.p1}/amenities/${amenityId}/availability`, a.frontDesk.accessToken, {
      from: day,
      to: day,
    });
    return avail.body.slots.find((s: { startsAt: string }) => s.startsAt === at(day, hhmm));
  };
  /** Moves a booking so it is in progress now: started 30 minutes ago, ends 30 minutes from now (test setup only). */
  const inProgress = (bookingId: string) =>
    h.db.superPool.query(
      `UPDATE bookings.booking SET starts_at = now() - interval '30 minutes', ends_at = now() + interval '30 minutes',
         blocked_during = tstzrange(now() - interval '30 minutes', now() + interval '30 minutes', '[)')
       WHERE id = $1`,
      [bookingId],
    );

  beforeAll(async () => {
    const newAmenity = async (name: string, body: object) => {
      const created = await expectStatus(
        await hp(`/properties/${a.p1}/amenities`, tok(), { name, category: 'B1', ...body }),
        201,
      );
      await expectStatus(
        await putAmenityWrite(h, `/properties/${a.p1}/amenities/${created.id}/schedule`, tok(), { windows: ALL_DAYS }),
        200,
      );
      return created.id as string;
    };
    limitAmenity = await newAmenity('B1 Limit', { mode: 'exclusive', limits: { ...ADVANCE, maxActivePerMember: 1 } });
    modeAmenity = await newAmenity('B1 Mode', { mode: 'exclusive', limits: ADVANCE });
    closureAmenity = await newAmenity('B1 Closure', { mode: 'exclusive', limits: ADVANCE });
    poolAmenity = await newAmenity('B1 Pool', { mode: 'shared', capacity: 20, limits: ADVANCE });
    raceAmenity = await newAmenity('B1 Race', { mode: 'exclusive', limits: ADVANCE });
    tennisAmenity = await newAmenity('B1 Tennis', { mode: 'exclusive', limits: ADVANCE });
  }, 120_000);

  it('OQ-52 BR-BKG-01: a three-slot exclusive booking, once checked in, keeps its second and third slots taken', async () => {
    const day = freshDay();
    // Quotes are taken while the later slots are still free: a quote of a taken slot carries no terms hash.
    const hashes: Record<string, string> = {};
    for (const hhmm of ['11:00', '12:00']) {
      hashes[hhmm] = (
        await hp(`/properties/${a.p1}/bookings/quote`, a.frontDesk.accessToken, {
          amenityId: tennisAmenity,
          startsAt: [at(day, hhmm)],
          headCount: 1,
        })
      ).body.termsHash as string;
    }
    const booked = await staffBooking(tennisAmenity, [at(day, '10:00'), at(day, '11:00'), at(day, '12:00')]);
    const check = await checkIn(booked.id, booked.version);
    expect(check.status, JSON.stringify(check.body)).toBe(200);
    for (const hhmm of ['11:00', '12:00']) {
      const hash = hashes[hhmm]!;
      const clash = await book(a.frontDesk.accessToken, a.p1, {
        amenityId: tennisAmenity,
        startsAt: [at(day, hhmm)],
        acceptedTermsHash: hash,
        memberId: members.two,
        unitId: units['A-002'],
      });
      expect(clash.status, JSON.stringify(clash.body)).toBe(409);
      expect(code(clash)).toBe('BOOKING_SLOT_TAKEN');
      expect((await freeAt(tennisAmenity, day, hhmm))?.state).toBe('taken');
    }
  });

  it('OQ-52 BR-BKG-02: heads of a checked-in shared booking count against capacity', async () => {
    const day = freshDay();
    const booked = await staffBooking(poolAmenity, [at(day, '09:00')], { headCount: 15 });
    expect((await checkIn(booked.id, booked.version)).status).toBe(200);
    const hash = (
      await hp(`/properties/${a.p1}/bookings/quote`, a.frontDesk.accessToken, {
        amenityId: poolAmenity,
        startsAt: [at(day, '09:00')],
        headCount: 6,
      })
    ).body.termsHash as string;
    const over = await book(a.frontDesk.accessToken, a.p1, {
      amenityId: poolAmenity,
      startsAt: [at(day, '09:00')],
      headCount: 6,
      acceptedTermsHash: hash,
      memberId: members.two,
      unitId: units['A-002'],
    });
    expect(over.status, JSON.stringify(over.body)).toBe(422);
    expect(code(over)).toBe('CAPACITY_EXCEEDED');
  });

  it('OQ-52 AMN-02: the mode cannot change while a checked-in booking is in progress (409 INVALID_STATE)', async () => {
    const day = freshDay();
    const booked = await staffBooking(modeAmenity, [at(day, '13:00')]);
    await inProgress(booked.id);
    expect((await checkIn(booked.id, booked.version)).status).toBe(200);
    const version = await amenityVersion(h, tok(), a.p1, modeAmenity);
    const res = await h.patch(`/properties/${a.p1}/amenities/${modeAmenity}`, tok(), {
      mode: 'shared',
      capacity: 2,
      version,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(code(res)).toBe('INVALID_STATE');
  });

  it('OQ-52 BR-BKG-04: a checked-in booking does not count toward the member limit (OQ-57)', async () => {
    // A member of its own: the limit counts every future booking of the member, so earlier tests must not share it.
    const fresh = (
      await expectStatus(
        await hp(`/properties/${a.p1}/members`, tok(), { name: 'B1 Limit Member', mobile: '+919800000901' }),
        201,
      )
    ).id as string;
    const current = await h.get(`/properties/${a.p1}/members/${fresh}`, tok());
    expect(
      (
        await hp(`/properties/${a.p1}/members/${fresh}/status`, tok(), {
          status: 'active',
          version: current.body.version,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await hp(`/properties/${a.p1}/units/${units['A-002']}/occupancies`, tok(), {
          memberId: fresh,
          type: 'family',
          startDate: '2026-01-01',
          isPrimary: false,
        })
      ).status,
    ).toBe(201);
    const day = freshDay();
    const first = await staffBooking(limitAmenity, [at(day, '09:00')], { memberId: fresh, unitId: units['A-002'] });
    expect((await checkIn(first.id, first.version)).status).toBe(200);
    // The member is at the limit of one only while the first booking is held, pending or confirmed; checked in, it no longer counts.
    const second = await staffBooking(limitAmenity, [at(day, '10:00')], { memberId: fresh, unitId: units['A-002'] });
    expect(second.status).toBe('confirmed');
    const hash = (
      await hp(`/properties/${a.p1}/bookings/quote`, a.frontDesk.accessToken, {
        amenityId: limitAmenity,
        startsAt: [at(day, '11:00')],
        headCount: 1,
      })
    ).body.termsHash as string;
    const third = await book(a.frontDesk.accessToken, a.p1, {
      amenityId: limitAmenity,
      startsAt: [at(day, '11:00')],
      acceptedTermsHash: hash,
      memberId: fresh,
      unitId: units['A-002'],
    });
    expect(third.status, JSON.stringify(third.body)).toBe(422);
    expect(code(third)).toBe('BOOKING_LIMIT_REACHED');
  });

  it('OQ-52 AMN-09: a closure over a checked-in booking succeeds, leaves it checked in and cancels the other overlapping bookings', async () => {
    const day = freshDay();
    const checkedIn = await staffBooking(closureAmenity, [at(day, '09:00')]);
    const overlapping = await staffBooking(closureAmenity, [at(day, '10:00')]);
    expect((await checkIn(checkedIn.id, checkedIn.version)).status).toBe(200);
    const res = await h.req('post', `/properties/${a.p1}/amenities/${closureAmenity}/closures`, {
      token: tok(),
      body: { startsAt: at(day, '09:30'), endsAt: at(day, '10:30'), reason: 'Resurfacing' },
      headers: { 'Idempotency-Key': KEY() },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.cancelledBookingIds).toEqual([overlapping.id]);
    expect((await current(checkedIn.id)).status).toBe('checked_in');
    expect((await current(overlapping.id)).status).toBe('cancelled');
  });

  it('OQ-52 BKG-11: after complete, the rest of a checked-in booking is free again', async () => {
    const day = freshDay();
    const booked = await staffBooking(tennisAmenity, [at(day, '13:00'), at(day, '14:00')]);
    expect((await checkIn(booked.id, booked.version)).status).toBe(200);
    expect((await complete(booked.id, 2)).status).toBe(200);
    expect((await freeAt(tennisAmenity, day, '14:00'))?.state).toBe('free');
    const next = await staffBooking(tennisAmenity, [at(day, '14:00')]);
    expect(next.status).toBe('confirmed');
  });

  it('OQ-52 @concurrency: check-in racing overlapping creates leaves one blocking booking per slot', async () => {
    for (let round = 0; round < 4; round++) {
      const day = freshDay();
      const startsAt = [at(day, '15:00')];
      // Quote while the slot is still free: a quote of a taken slot carries no terms hash.
      const hash = (
        await hp(`/properties/${a.p1}/bookings/quote`, a.frontDesk.accessToken, {
          amenityId: raceAmenity,
          startsAt,
          headCount: 1,
        })
      ).body.termsHash as string;
      const booked = await staffBooking(raceAmenity, startsAt);
      const attempts = Array.from({ length: 6 }, () =>
        book(a.frontDesk.accessToken, a.p1, {
          amenityId: raceAmenity,
          startsAt,
          acceptedTermsHash: hash,
          memberId: members.two,
          unitId: units['A-002'],
        }),
      );
      const [check, ...creates] = await Promise.all([checkIn(booked.id, booked.version), ...attempts]);
      expect(check!.status).toBe(200);
      for (const r of creates) {
        expect(r.status, JSON.stringify(r.body)).toBe(409);
        expect(code(r)).toBe('BOOKING_SLOT_TAKEN');
      }
      const blocking = await h.db.superPool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM bookings.booking WHERE amenity_id = $1 AND starts_at = $2 AND status IN ('held','pending_approval','confirmed','checked_in')`,
        [raceAmenity, startsAt[0]],
      );
      expect(blocking.rows[0]!.n).toBe(1);
    }
  }, 120_000);
});

describe('m9 a plain blackout and booking creation for one amenity serialise on the amenity lock (AMN-03, BR-BKG-02)', () => {
  it('m9 @concurrency: Given creates racing a blackout over the same slot, Then the blackout is accepted, every create is a booking or a business refusal, and a later create is refused', async () => {
    const amenity = await expectStatus(
      await hp(`/properties/${a.p1}/amenities`, a.pm.accessToken, {
        name: 'B1 Blackout Race',
        category: 'B1',
        mode: 'exclusive',
        limits: ADVANCE,
      }),
      201,
    );
    await expectStatus(
      await putAmenityWrite(h, `/properties/${a.p1}/amenities/${amenity.id}/schedule`, a.pm.accessToken, {
        windows: ALL_DAYS,
      }),
      200,
    );
    const amenityId = amenity.id as string;
    for (let round = 0; round < 3; round++) {
      const day = freshDay();
      const startsAt = [at(day, '17:00')];
      const hash = (
        await hp(`/properties/${a.p1}/bookings/quote`, a.frontDesk.accessToken, { amenityId, startsAt, headCount: 1 })
      ).body.termsHash as string;
      const creates = Array.from({ length: 6 }, (_, i) =>
        book(a.frontDesk.accessToken, a.p1, {
          amenityId,
          startsAt,
          acceptedTermsHash: hash,
          memberId: i % 2 ? members.one : members.two,
          unitId: i % 2 ? units['A-001'] : units['A-002'],
        }),
      );
      const blackout = hp(`/properties/${a.p1}/amenities/${amenityId}/blackouts`, a.pm.accessToken, {
        startsAt: at(day, '17:00'),
        endsAt: at(day, '18:00'),
        reason: 'Pump repair',
      });
      const [blackoutRes, ...results] = await Promise.all([blackout, ...creates]);
      expect(blackoutRes!.status, JSON.stringify(blackoutRes!.body)).toBe(201);
      for (const r of results) {
        expect(r!.status, JSON.stringify(r!.body)).toBeLessThan(500);
        if (r!.status !== 201) expect(code(r!)).not.toBe('INTERNAL');
      }
      // Once the blackout has committed, a new create in the window is refused.
      const late = await book(a.frontDesk.accessToken, a.p1, {
        amenityId,
        startsAt,
        acceptedTermsHash: hash,
        memberId: members.two,
        unitId: units['A-002'],
      });
      expect(late.status, JSON.stringify(late.body)).toBeGreaterThanOrEqual(400);
      expect(late.status).toBeLessThan(500);
    }
  }, 120_000);

  it('m9 @concurrency AMN-03: Given another transaction holds the amenity row, When a blackout is posted, Then it waits for that lock and succeeds after release', async () => {
    const amenity = await expectStatus(
      await hp(`/properties/${a.p1}/amenities`, a.pm.accessToken, {
        name: 'M9 Lock Probe',
        category: 'B1',
        mode: 'exclusive',
        limits: ADVANCE,
      }),
      201,
    );
    const day = freshDay();
    const holder = await h.db.superPool.connect();
    try {
      await holder.query('BEGIN');
      // NO KEY UPDATE conflicts with the FOR UPDATE of booking creation but not with the KEY SHARE that the blackout's
      // foreign key takes, so only an explicit amenity lock makes the blackout wait here.
      await holder.query('SELECT id FROM bookings.amenity WHERE id = $1 FOR NO KEY UPDATE', [amenity.id]);
      let settled = false;
      const blackout = hp(`/properties/${a.p1}/amenities/${amenity.id}/blackouts`, a.pm.accessToken, {
        startsAt: at(day, '17:00'),
        endsAt: at(day, '18:00'),
        reason: 'Pump repair',
      }).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(settled, 'the blackout finished without waiting for the amenity lock').toBe(false);
      await holder.query('COMMIT');
      expect((await blackout).status).toBe(201);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  }, 30_000);
});

describe('OQ-53 staff list of bookings a blackout affects (booking:read; consumers 403)', () => {
  const base = (amenityId: string, blackoutId: string) =>
    `/properties/${a.p1}/amenities/${amenityId}/blackouts/${blackoutId}/affected-bookings`;
  const addBlackout = async (amenityId: string, startsAt: string, endsAt: string) => {
    const res = await hp(`/properties/${a.p1}/amenities/${amenityId}/blackouts`, a.pm.accessToken, {
      startsAt,
      endsAt,
      reason: 'Resurfacing',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  };

  it('OQ-53: a manager sees the confirmed booking that overlaps the blackout; nothing is cancelled or changed', async () => {
    const day = freshDay();
    const tok = a.pm.accessToken;
    const bk = await staffBooking(amenities.court, [at(day, '10:00')]);
    const blackoutId = await addBlackout(amenities.court, at(day, '10:30'), at(day, '11:30'));
    const res = await h.get(base(amenities.court, blackoutId), tok);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.pageInfo.nextCursor).toBeNull();
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ id: bk.id, amenityId: amenities.court, status: 'confirmed' });
    const after = await h.get(bookingPath(bk.id), tok);
    expect(after.body).toMatchObject({ status: 'confirmed', version: bk.version });
    expect(await outboxTypes(bk.id)).not.toContain('bookings.booking.cancelled.v1');
  });

  it('OQ-53: a booking that ends exactly when the blackout starts is not listed', async () => {
    const day = freshDay();
    const tok = a.pm.accessToken;
    await staffBooking(amenities.court, [at(day, '09:00')]);
    const blackoutId = await addBlackout(amenities.court, at(day, '10:00'), at(day, '10:30'));
    const res = await h.get(base(amenities.court, blackoutId), tok);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], pageInfo: { nextCursor: null, hasNextPage: false } });
  });

  it('OQ-53: a cancelled booking is not listed', async () => {
    const day = freshDay();
    const tok = a.pm.accessToken;
    const bk = await staffBooking(amenities.court, [at(day, '10:00')]);
    const cancelled = await hp(
      bookingPath(bk.id, 'cancel'),
      tok,
      { version: bk.version, reason: 'Plans changed' },
      { 'Idempotency-Key': KEY() },
    );
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const blackoutId = await addBlackout(amenities.court, at(day, '10:30'), at(day, '11:30'));
    const res = await h.get(base(amenities.court, blackoutId), tok);
    expect(res.body.items).toEqual([]);
  });

  it('OQ-53: a blackout that affects nothing returns an empty page, not an error', async () => {
    const day = freshDay();
    const blackoutId = await addBlackout(amenities.court, at(day, '12:00'), at(day, '13:00'));
    const res = await h.get(base(amenities.court, blackoutId), a.pm.accessToken);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], pageInfo: { nextCursor: null, hasNextPage: false } });
  });

  it('OQ-53: affected bookings page by start time with a cursor, and each appears once', async () => {
    const day = freshDay();
    const tok = a.pm.accessToken;
    const first = await staffBooking(amenities.pool, [at(day, '10:00')]);
    const second = await staffBooking(amenities.pool, [at(day, '11:00')]);
    const third = await staffBooking(amenities.pool, [at(day, '12:00')]);
    const blackoutId = await addBlackout(amenities.pool, at(day, '09:30'), at(day, '12:30'));
    const page1 = await h.get(`${base(amenities.pool, blackoutId)}?limit=2`, tok);
    expect(page1.status, JSON.stringify(page1.body)).toBe(200);
    expect(page1.body.items.map((x: { id: string }) => x.id)).toEqual([first.id, second.id]);
    expect(page1.body.pageInfo.nextCursor).toEqual(expect.any(String));
    const page2 = await h.get(
      `${base(amenities.pool, blackoutId)}?limit=2&cursor=${encodeURIComponent(page1.body.pageInfo.nextCursor)}`,
      tok,
    );
    expect(page2.body.items.map((x: { id: string }) => x.id)).toEqual([third.id]);
    expect(page2.body.pageInfo.nextCursor).toBeNull();
  });

  it('OQ-53: a page size outside 1 to 200 is refused (400); a malformed blackout id answers 404 (H-2)', async () => {
    const day = freshDay();
    const blackoutId = await addBlackout(amenities.court, at(day, '12:00'), at(day, '13:00'));
    expect((await h.get(`${base(amenities.court, blackoutId)}?limit=0`, a.pm.accessToken)).status).toBe(400);
    expect((await h.get(`${base(amenities.court, blackoutId)}?limit=500`, a.pm.accessToken)).status).toBe(400);
    const malformed = await h.get(
      `/properties/${a.p1}/amenities/${amenities.court}/blackouts/not-a-uuid/affected-bookings`,
      a.pm.accessToken,
    );
    expect(malformed.status).toBe(404);
  });

  it('OQ-53: a consumer is refused (403) and the bookings are not read', async () => {
    const day = freshDay();
    const blackoutId = await addBlackout(amenities.court, at(day, '12:00'), at(day, '13:00'));
    const res = await h.get(base(amenities.court, blackoutId), consumerToken);
    expect(res.status).toBe(403);
    expect(code(res)).toBe('FORBIDDEN');
  });

  it('@isolation NFR-08 OQ-53: another tenant, another property, another amenity and an unknown blackout get 404, audited', async () => {
    const day = freshDay();
    const blackoutId = await addBlackout(amenities.court, at(day, '12:00'), at(day, '13:00'));
    const otherTenant = await h.get(base(amenities.court, blackoutId), b.admin.accessToken);
    expect(otherTenant.status).toBe(404);
    const otherProperty = await h.get(base(amenities.court, blackoutId), a.pm2.accessToken);
    expect(otherProperty.status).toBe(404);
    const otherAmenity = await h.get(base(amenities.pool, blackoutId), a.pm.accessToken);
    expect(otherAmenity.status).toBe(404);
    const unknown = await h.get(base(amenities.court, '0195f3a0-0000-7000-8000-00000000dead'), a.pm.accessToken);
    expect(unknown.status).toBe(404);
    const denied = await h.db.superPool.query(
      `SELECT 1 FROM audit.audit_log WHERE action = 'access.denied' AND entity_id = $1`,
      [blackoutId],
    );
    expect(denied.rows.length).toBeGreaterThanOrEqual(1);
  });
});

describe('OQ-53 verification: roles, audited 404, read only, schema and paging of the affected-bookings list', () => {
  const base = (amenityId: string, blackoutId: string, propertyId: string = a.p1) =>
    `/properties/${propertyId}/amenities/${amenityId}/blackouts/${blackoutId}/affected-bookings`;
  const addBlackout = async (amenityId: string, startsAt: string, endsAt: string) => {
    const res = await hp(`/properties/${a.p1}/amenities/${amenityId}/blackouts`, a.pm.accessToken, {
      startsAt,
      endsAt,
      reason: 'Resurfacing',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.id as string;
  };
  const deniedFor = async (userId: string, entityId: string) =>
    (
      await h.db.superPool.query(
        `SELECT 1 FROM audit.audit_log
          WHERE action = 'access.denied' AND actor_user_id = $1 AND entity_id = $2 AND entity_type = 'amenity_blackout'`,
        [userId, entityId],
      )
    ).rows.length;
  const route = V1_ROUTES.find((r) => r.operationId === 'listBlackoutAffectedBookings')!;

  it('OQ-53: every staff role (tenant admin, manager, accountant, front desk, auditor) reads the list; the consumer is 403 and no token is 401', async () => {
    const day = freshDay();
    const bk = await staffBooking(amenities.court, [at(day, '10:00')]);
    const blackoutId = await addBlackout(amenities.court, at(day, '10:30'), at(day, '11:30'));
    const path = base(amenities.court, blackoutId);
    for (const who of [a.admin, a.pm, a.accountant, a.frontDesk, a.auditor]) {
      const res = await h.get(path, who.accessToken);
      expect(res.status, who.role).toBe(200);
      expect(
        res.body.items.map((x: { id: string }) => x.id),
        who.role,
      ).toEqual([bk.id]);
    }
    const consumer = await h.get(path, consumerToken);
    expect(consumer.status).toBe(403);
    expect(code(consumer)).toBe('FORBIDDEN');
    const anon = await h.get(path, null);
    expect(anon.status).toBe(401);
    expect(code(anon)).toBe('UNAUTHENTICATED');
  });

  it('@isolation NFR-08 OQ-53: each refused lookup (other tenant, other property, other amenity, unknown id) is the same 404 and is audited once for its actor', async () => {
    const day = freshDay();
    const blackoutId = await addBlackout(amenities.court, at(day, '12:00'), at(day, '13:00'));
    const unknownId = '0195f3a0-0000-7000-8000-00000000d00d';
    const cases: { name: string; token: string; actor: string; path: string; entity: string }[] = [
      {
        name: 'other tenant',
        token: b.admin.accessToken,
        actor: b.admin.userId,
        path: base(amenities.court, blackoutId),
        entity: blackoutId,
      },
      {
        name: 'other property, same tenant (manager)',
        token: a.pm2.accessToken,
        actor: a.pm2.userId,
        path: base(amenities.court, blackoutId),
        entity: blackoutId,
      },
      {
        name: 'other property, same tenant (front desk)',
        token: a.frontDesk2.accessToken,
        actor: a.frontDesk2.userId,
        path: base(amenities.court, blackoutId),
        entity: blackoutId,
      },
      {
        name: 'other amenity',
        token: a.pm.accessToken,
        actor: a.pm.userId,
        path: base(amenities.pool, blackoutId),
        entity: blackoutId,
      },
      {
        name: 'unknown blackout',
        token: a.pm.accessToken,
        actor: a.pm.userId,
        path: base(amenities.court, unknownId),
        entity: unknownId,
      },
    ];
    const bodies: unknown[] = [];
    for (const c of cases) {
      const before = await deniedFor(c.actor, c.entity);
      const res = await h.get(c.path, c.token);
      expect(res.status, c.name).toBe(404);
      expect(code(res), c.name).toBe('NOT_FOUND');
      expect(await deniedFor(c.actor, c.entity), c.name).toBe(before + 1);
      const { requestId: _omit, ...envelope } = res.body.error as Record<string, unknown>;
      bodies.push(envelope);
    }
    // A foreign record is indistinguishable from one that does not exist.
    for (const e of bodies) expect(e).toEqual(bodies[0]);
  });

  it('OQ-53: a blackout that has been removed answers 404', async () => {
    const day = freshDay();
    const blackoutId = await addBlackout(amenities.court, at(day, '12:00'), at(day, '13:00'));
    const gone = await h.del(
      `/properties/${a.p1}/amenities/${amenities.court}/blackouts/${blackoutId}`,
      a.pm.accessToken,
    );
    expect(gone.status, JSON.stringify(gone.body)).toBeLessThan(300);
    const res = await h.get(base(amenities.court, blackoutId), a.pm.accessToken);
    expect(res.status).toBe(404);
    expect(code(res)).toBe('NOT_FOUND');
  });

  it('OQ-53: a pending-approval booking is listed, and is dropped from the list once it is rejected', async () => {
    const day = freshDay();
    const pending = await staffBooking(amenities.approval, [at(day, '10:00')]);
    expect(pending.status).toBe('pending_approval');
    const blackoutId = await addBlackout(amenities.approval, at(day, '09:30'), at(day, '10:30'));
    const listed = await h.get(base(amenities.approval, blackoutId), a.pm.accessToken);
    expect(listed.body.items.map((x: { id: string; status: string }) => [x.id, x.status])).toEqual([
      [pending.id, 'pending_approval'],
    ]);
    const rejected = await hp(bookingPath(pending.id, 'reject'), a.pm.accessToken, {
      version: pending.version,
      reason: 'Blackout added',
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    const after = await h.get(base(amenities.approval, blackoutId), a.pm.accessToken);
    expect(after.body.items).toEqual([]);
  });

  it('OQ-53: a maintenance closure leaves nothing to list (its bookings were cancelled with it)', async () => {
    const day = freshDay();
    await staffBooking(amenities.closable, [at(day, '10:00')]);
    const res = await h.req('post', `/properties/${a.p1}/amenities/${amenities.closable}/closures`, {
      token: a.pm.accessToken,
      body: { startsAt: at(day, '09:30'), endsAt: at(day, '10:30'), reason: 'Resurfacing' },
      headers: { 'Idempotency-Key': KEY() },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const list = await h.get(base(amenities.closable, res.body.blackout.id), a.pm.accessToken);
    expect(list.status).toBe(200);
    expect(list.body.items).toEqual([]);
  });

  it('OQ-53: listing is read only: no booking version, no outbox row and no audit write row is added', async () => {
    const day = freshDay();
    const bk = await staffBooking(amenities.court, [at(day, '10:00')]);
    const blackoutId = await addBlackout(amenities.court, at(day, '10:30'), at(day, '11:30'));
    const counts = async () =>
      (
        await h.db.superPool.query<{ outbox: number; audit: number; version: number }>(
          `SELECT (SELECT count(*)::int FROM bookings.outbox_event) AS outbox,
                  (SELECT count(*)::int FROM audit.audit_log WHERE tenant_id = $2) AS audit,
                  (SELECT version FROM bookings.booking WHERE id = $1) AS version`,
          [bk.id, a.tenantId],
        )
      ).rows[0];
    const before = await counts();
    expect((await h.get(base(amenities.court, blackoutId), a.pm.accessToken)).status).toBe(200);
    expect(await counts()).toEqual(before);
  });

  it('OQ-53: the response conforms to the documented BookingPage and the documented example does too; errors use documented codes', async () => {
    const day = freshDay();
    await staffBooking(amenities.court, [at(day, '10:00')]);
    const blackoutId = await addBlackout(amenities.court, at(day, '10:30'), at(day, '11:30'));
    const res = await h.get(base(amenities.court, blackoutId), a.pm.accessToken);
    expect(res.status).toBe(200);
    const parsed = route.response.safeParse(res.body);
    expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
    expect(res.body.items).toHaveLength(1);
    const example = (route as unknown as { examples?: { response?: unknown } }).examples?.response;
    expect(example).toBeDefined();
    expect(route.response.safeParse(example).success).toBe(true);
    const documented = (route as unknown as { codes?: Record<number, string[]> }).codes ?? {};
    const refused = await h.get(`${base(amenities.court, blackoutId)}?limit=0`, a.pm.accessToken);
    expect([refused.status, code(refused)]).toEqual([400, 'VALIDATION_FAILED']);
    expect(documented[400]).toContain('VALIDATION_FAILED');
    expect(documented[403]).toContain('FORBIDDEN');
    expect(documented[404]).toContain('NOT_FOUND');
    expect(typeof refused.body.error.requestId).toBe('string');
  });

  it('OQ-53: a non-numeric, fractional or oversized paging parameter is 400, and an undecodable cursor is ignored (first page)', async () => {
    const day = freshDay();
    await staffBooking(amenities.court, [at(day, '10:00')]);
    const blackoutId = await addBlackout(amenities.court, at(day, '10:30'), at(day, '11:30'));
    const path = base(amenities.court, blackoutId);
    for (const q of ['limit=abc', 'limit=1.5', 'limit=-1', `cursor=${'x'.repeat(501)}`]) {
      const res = await h.get(`${path}?${q}`, a.pm.accessToken);
      expect(res.status, q).toBe(400);
      expect(code(res), q).toBe('VALIDATION_FAILED');
    }
    // A cursor that is not valid base64url JSON of [time, id] is ignored and the first page is returned.
    const ignored = [Buffer.from('not json').toString('base64url'), Buffer.from('[1,2]').toString('base64url'), '%%%'];
    for (const cursor of ignored) {
      const res = await h.get(path, a.pm.accessToken, { cursor });
      expect(res.status, cursor).toBe(200);
    }
  });

  it('OQ-53: three bookings with one start time page one by one in id order with no repeats (shared amenity)', async () => {
    const day = freshDay();
    const made = [] as { id: string }[];
    for (let i = 0; i < 3; i++) made.push(await staffBooking(amenities.pool, [at(day, '10:00')]));
    const blackoutId = await addBlackout(amenities.pool, at(day, '09:30'), at(day, '10:30'));
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 6; i++) {
      const res = await h.get(base(amenities.pool, blackoutId), a.pm.accessToken, { limit: 1, cursor });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      seen.push(...res.body.items.map((x: { id: string }) => x.id));
      if (!res.body.pageInfo.hasNextPage) break;
      cursor = res.body.pageInfo.nextCursor as string;
    }
    expect(seen).toEqual(made.map((x) => x.id).sort());
  });
});
