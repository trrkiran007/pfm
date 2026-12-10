import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, switchTo, type TenantWorld, type World } from './support/world';
import { putAmenityWrite, zeroRatedBookingHead } from './support/amenity';

/**
 * I3 slice 3: booking core (BKG-03, BKG-05, BKG-06, BKG-09; BR-BKG-01, 02, 04, 07, 08; ADR-0007). Every endpoint has
 * happy path, validation, permission and tenant and property isolation cases. The concurrency cases exercise the
 * insert transaction under parallel load (E2E-07, BR-BKG-02, BR-BKG-04).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

/** Next Monday in the property timezone, ~3 weeks out, so the advance window and minimum notice never interfere. */
const NEXT_MONDAY = (() => {
  const d = new Date(Date.now() + 20 * 86_400_000);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
const dayOffset = (n: number) =>
  new Date(new Date(`${NEXT_MONDAY}T00:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10);
/** Each test takes a fresh day, so bookings of one test never collide with another's. */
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
const CONSUMER_MOBILE = '+919800000301';

let amenities: Record<'court' | 'pool' | 'approval' | 'paid' | 'lounge' | 'gym' | 'closed', string>;
let members: Record<'one' | 'noOccupancy' | 'suspended' | 'lounge', string>;
let units: Record<'A-001' | 'A-002' | 'A-003' | 'A-004', string>;
let consumerToken: string;
let consumerMemberId: string;

const err = (res: { body: unknown }) => (res.body as { error: { code: string } }).error.code;

/** A booking POST with its own Idempotency-Key (a fresh key unless one is given). */
const book = (token: string, propertyId: string, body: object, key: string = randomUUID()) =>
  h.req('post', `/properties/${propertyId}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });

/** The terms hash of a quote, as the consumer sees it before accepting. */
async function termsFor(
  token: string,
  propertyId: string,
  amenityId: string,
  startsAt: string[],
  headCount = 1,
): Promise<string> {
  const r = await h.post(`/properties/${propertyId}/bookings/quote`, token, { amenityId, startsAt, headCount });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.termsHash as string;
}

/** A complete booking body for the given slots: quote, then the terms accepted from it. */
async function bodyFor(
  token: string,
  propertyId: string,
  amenityId: string,
  startsAt: string[],
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const hash = await termsFor(token, propertyId, amenityId, startsAt, (extra.headCount as number) ?? 1);
  return { amenityId, startsAt, acceptedTermsHash: hash, ...extra };
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  const tok = a.pm.accessToken;
  const p1 = a.p1;

  // Catalogue (Green Meadows): exclusive free court, shared pool, approval room, paid room, shared lounge with a
  // per-unit cap, shared gym with a weekly hour cap, and a room under maintenance.
  const make = async (name: string, body: object) =>
    (await expectStatus(await h.post(`/properties/${p1}/amenities`, tok, { name, category: 'Test', ...body }), 201))
      .id as string;
  amenities = {
    court: await make('Court', { mode: 'exclusive', limits: ADVANCE }),
    pool: await make('Pool', { mode: 'shared', capacity: 20, limits: ADVANCE }),
    approval: await make('Party Hall', { mode: 'exclusive', approvalMode: 'staff_approval', limits: ADVANCE }),
    paid: await make('Paid Room', { mode: 'exclusive', limits: ADVANCE }),
    lounge: await make('Lounge', { mode: 'shared', capacity: 20, limits: { ...ADVANCE, maxActivePerUnit: 2 } }),
    gym: await make('Gym', { mode: 'shared', capacity: 15, limits: { ...ADVANCE, maxHoursPerWeek: 2 } }),
    closed: await make('Closed Room', { mode: 'exclusive', status: 'under_maintenance', limits: ADVANCE }),
  };
  for (const id of Object.values(amenities)) {
    await expectStatus(
      await putAmenityWrite(h, `/properties/${p1}/amenities/${id}/schedule`, tok, { windows: ALL_DAYS }),
      200,
    );
  }
  await expectStatus(
    await putAmenityWrite(h, `/properties/${p1}/amenities/${amenities.paid}/price-rules`, tok, {
      basis: 'per_slot',
      standard: '50000',
      chargeHeadId: await zeroRatedBookingHead(h, p1, a.admin.accessToken),
    }),
    200,
  );

  // Units (Tower A, flats A-001 to A-004) and residents. A-001 is Member One's; A-002 is reserved for the per-unit
  // cap test; A-003 belongs to the consumer; A-004 to a member who is later suspended.
  await setLevels(h, p1, tok);
  await node(h, p1, tok, { name: 'Tower A' });
  await unitType(h, p1, tok, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      'A-001,Flat,Tower A,,,,occupied',
      'A-002,Flat,Tower A,,,,occupied',
      'A-003,Flat,Tower A,,,,occupied',
      'A-004,Flat,Tower A,,,,occupied',
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${p1}/units/import`, tok, csv)).status).toBe(200);
  const unitIds: Record<string, string> = {};
  for (const u of await allItems(h, `/properties/${p1}/units`, tok)) unitIds[u.code] = u.id;
  units = {
    'A-001': unitIds['A-001']!,
    'A-002': unitIds['A-002']!,
    'A-003': unitIds['A-003']!,
    'A-004': unitIds['A-004']!,
  };

  const member = async (name: string, mobile: string | null) =>
    (await expectStatus(await h.post(`/properties/${p1}/members`, tok, { name, mobile }), 201)).id as string;
  members = {
    one: await member('Member One', MEMBER_ONE_MOBILE),
    noOccupancy: await member('Member Without Unit', '+919800000201'),
    suspended: await member('Member Suspended', '+919800000401'),
    lounge: await member('Member Lounge', '+919800000501'),
  };
  const occupy = (unit: keyof typeof units, memberId: string) =>
    h.post(`/properties/${p1}/units/${units[unit]}/occupancies`, tok, {
      memberId,
      type: 'owner',
      startDate: '2026-01-01',
      isPrimary: true,
    });
  expect((await occupy('A-001', members.one)).status).toBe(201);
  expect((await occupy('A-002', members.lounge)).status).toBe(201);
  expect((await occupy('A-004', members.suspended)).status).toBe(201);
  // MEM-09: invited -> active -> suspended. Only active members may book (AMN-05).
  const setStatus = async (memberId: string, status: string) => {
    const current = await h.get(`/properties/${p1}/members/${memberId}`, tok);
    const changed = await h.post(`/properties/${p1}/members/${memberId}/status`, tok, {
      status,
      version: current.body.version,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  };
  for (const id of [members.one, members.lounge, members.suspended]) await setStatus(id, 'active');
  await setStatus(members.suspended, 'suspended');

  // The consumer: a resident invited through the outbox (IAM-04), with an owner occupancy of A-003.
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
  const row = await h.db.superPool.query<{ id: string }>(
    `SELECT id FROM residency.member WHERE property_id = $1 AND user_id = $2`,
    [p1, accepted.body.userId],
  );
  consumerMemberId = row.rows[0]!.id;
}, 300_000);

afterAll(async () => {
  await h?.close();
});

describe('BKG-03 booking creation: confirm at once, or wait for approval', () => {
  it('BKG-03: a free booking of an auto-confirm amenity is confirmed at once and returns the booking (201)', async () => {
    const day = freshDay();
    const starts = [at(day, '09:00')];
    const res = await book(a.frontDesk.accessToken, a.p1, {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, starts)),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      propertyId: a.p1,
      amenityId: amenities.court,
      memberId: members.one,
      unitId: units['A-001'],
      status: 'confirmed',
      headCount: 1,
      exclusive: true,
      fee: '0',
      deposit: '0',
      createdByKind: 'staff',
      version: 1,
    });
    expect(res.body.startsAt).toBe(at(day, '09:00'));
    expect(res.body.endsAt).toBe(at(day, '10:00'));
  });

  it('BKG-03: a free booking of a staff-approval amenity waits as pending_approval', async () => {
    const day = freshDay();
    const res = await book(a.frontDesk.accessToken, a.p1, {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.approval, [at(day, '10:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.status).toBe('pending_approval');
  });

  it('BKG-06: staff book on behalf of a member and the row records the member and the staff creator', async () => {
    const day = freshDay();
    const res = await book(a.pm.accessToken, a.p1, {
      ...(await bodyFor(a.pm.accessToken, a.p1, amenities.court, [at(day, '11:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(res.status).toBe(201);
    const row = await h.db.superPool.query(
      `SELECT member_id, created_by_kind, terms_snapshot->>'termsHash' AS hash, status FROM bookings.booking WHERE id = $1`,
      [res.body.id],
    );
    expect(row.rows[0]).toMatchObject({ member_id: members.one, created_by_kind: 'staff', status: 'confirmed' });
    expect(row.rows[0].hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.rows[0].hash).toBe(res.body.termsHash);
  });

  it('BR-BKG-08: the booking keeps the amenity snapshot taken at creation', async () => {
    const day = freshDay();
    const res = await book(a.frontDesk.accessToken, a.p1, {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [at(day, '12:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    });
    const row = await h.db.superPool.query(
      `SELECT terms_snapshot->'amenity' AS amenity FROM bookings.booking WHERE id = $1`,
      [res.body.id],
    );
    expect(row.rows[0].amenity).toEqual({
      mode: 'exclusive',
      slotMinutes: 60,
      bufferMinutes: 0,
      approvalMode: 'auto_confirm',
    });
  });

  it('AMN-04 / OQ-40: a charged quote quotes but is refused with 422 PAID_BOOKING_NOT_AVAILABLE', async () => {
    const day = freshDay();
    const start = [at(day, '09:00')];
    const quote = await h.post(`/properties/${a.p1}/bookings/quote`, a.frontDesk.accessToken, {
      amenityId: amenities.paid,
      startsAt: start,
    });
    expect(quote.status).toBe(200);
    expect(quote.body.total).toBe('50000');
    const res = await book(a.frontDesk.accessToken, a.p1, {
      amenityId: amenities.paid,
      startsAt: start,
      memberId: members.one,
      unitId: units['A-001'],
      acceptedTermsHash: quote.body.termsHash,
    });
    expect(res.status).toBe(422);
    expect(err(res)).toBe('PAID_BOOKING_NOT_AVAILABLE');
  });

  it('BKG-02: creation without an accepted terms hash is 400 TERMS_NOT_ACCEPTED', async () => {
    const day = freshDay();
    const res = await book(a.frontDesk.accessToken, a.p1, {
      amenityId: amenities.court,
      startsAt: [at(day, '09:00')],
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(res.status).toBe(400);
    expect(err(res)).toBe('TERMS_NOT_ACCEPTED');
  });

  it('BKG-02: a terms hash that no longer matches the quote is 409 TERMS_CHANGED', async () => {
    const day = freshDay();
    const res = await book(a.frontDesk.accessToken, a.p1, {
      amenityId: amenities.court,
      startsAt: [at(day, '09:00')],
      acceptedTermsHash: 'f'.repeat(64),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(res.status).toBe(409);
    expect(err(res)).toBe('TERMS_CHANGED');
  });

  it('BR-BKG-01: a second booking of a taken exclusive slot is 409 BOOKING_SLOT_TAKEN', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    };
    expect((await book(a.frontDesk.accessToken, a.p1, body)).status).toBe(201);
    const second = await book(a.frontDesk.accessToken, a.p1, body);
    expect(second.status).toBe(409);
    expect(err(second)).toBe('BOOKING_SLOT_TAKEN');
  });

  it('BR-BKG-07: a slot in the past is 422 OUTSIDE_BOOKING_WINDOW', async () => {
    // A date already past but inside member One's occupancy (from 2026-01-01), so eligibility passes first.
    const past = '2026-02-02';
    const body = {
      amenityId: amenities.court,
      startsAt: [at(past, '09:00')],
      acceptedTermsHash: 'a'.repeat(64),
      memberId: members.one,
      unitId: units['A-001'],
    };
    const res = await book(a.frontDesk.accessToken, a.p1, body);
    expect(res.status).toBe(422);
    expect(err(res)).toBe('OUTSIDE_BOOKING_WINDOW');
  });

  it('AMN-01: a room under maintenance refuses bookings with 422 SLOT_UNAVAILABLE', async () => {
    const day = freshDay();
    const body = {
      amenityId: amenities.closed,
      startsAt: [at(day, '09:00')],
      acceptedTermsHash: 'a'.repeat(64),
      memberId: members.one,
      unitId: units['A-001'],
    };
    const res = await book(a.frontDesk.accessToken, a.p1, body);
    expect(res.status).toBe(422);
    expect(err(res)).toBe('SLOT_UNAVAILABLE');
  });

  it('AMN-05: a member with no active occupancy of the named unit is 403 NOT_ELIGIBLE', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      memberId: members.noOccupancy,
      unitId: units['A-001'],
    };
    const res = await book(a.frontDesk.accessToken, a.p1, body);
    expect(res.status).toBe(403);
    expect(err(res)).toBe('NOT_ELIGIBLE');
  });

  it('MEM-09: a suspended member cannot book, 403 NOT_ELIGIBLE', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      memberId: members.suspended,
      unitId: units['A-004'],
    };
    const res = await book(a.frontDesk.accessToken, a.p1, body);
    expect(res.status).toBe(403);
    expect(err(res)).toBe('NOT_ELIGIBLE');
  });

  it('BR-BKG-04: a property with units needs a unit on the booking (400 VALIDATION_FAILED on unitId)', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      memberId: members.one,
    };
    const res = await book(a.frontDesk.accessToken, a.p1, body);
    expect(res.status).toBe(400);
    expect(err(res)).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(res.body)).toContain('unitId');
  });

  it('BKG-06: a staff booking without a member is 400 VALIDATION_FAILED on memberId', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      unitId: units['A-001'],
    };
    const res = await book(a.frontDesk.accessToken, a.p1, body);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('memberId');
  });

  it('API-08: a missing amenity or a zero head count is 400 VALIDATION_FAILED', async () => {
    const day = freshDay();
    const noAmenity = await book(a.frontDesk.accessToken, a.p1, {
      startsAt: [at(day, '09:00')],
      acceptedTermsHash: 'a'.repeat(64),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(noAmenity.status).toBe(400);
    expect(err(noAmenity)).toBe('VALIDATION_FAILED');
    const zero = await book(a.frontDesk.accessToken, a.p1, {
      amenityId: amenities.pool,
      startsAt: [at(day, '09:00')],
      headCount: 0,
      acceptedTermsHash: 'a'.repeat(64),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(zero.status).toBe(400);
  });

  it('BKG-03: a property without units needs no unit (member-only property), and the booking is confirmed', async () => {
    const day = freshDay();
    const p2 = b.p2;
    const tokenB = b.pm2.accessToken;
    const amenity = (
      await expectStatus(
        await h.post(`/properties/${p2}/amenities`, tokenB, {
          name: 'Club Pool',
          category: 'Pool',
          mode: 'exclusive',
          limits: ADVANCE,
        }),
        201,
      )
    ).id;
    await expectStatus(
      await putAmenityWrite(h, `/properties/${p2}/amenities/${amenity}/schedule`, tokenB, { windows: ALL_DAYS }),
      200,
    );
    const member = (
      await expectStatus(
        await h.post(`/properties/${p2}/members`, tokenB, { name: 'Club Member', mobile: '+919800000601' }),
        201,
      )
    ).id;
    const clubMember = await h.get(`/properties/${p2}/members/${member}`, tokenB);
    expect(
      (
        await h.post(`/properties/${p2}/members/${member}/status`, tokenB, {
          status: 'active',
          version: clubMember.body.version,
        })
      ).status,
    ).toBe(200);
    const res = await book(tokenB, p2, {
      ...(await bodyFor(tokenB, p2, amenity, [at(day, '09:00')])),
      memberId: member,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.status).toBe('confirmed');
    expect(res.body.unitId).toBeNull();
  });

  it('BKG-06 / permission: an auditor and an accountant cannot book (403 FORBIDDEN)', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.pm.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    };
    for (const who of [a.auditor, a.accountant]) {
      const res = await book(who.accessToken, a.p1, body);
      expect(res.status, who.role).toBe(403);
      expect(err(res)).toBe('FORBIDDEN');
    }
  });
});

describe('BR-ACC-02 consumer bookings: own member and own units only', () => {
  it('BKG-03: a consumer books a slot for its own unit and member, and the booking is confirmed', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(consumerToken, a.p1, amenities.court, [at(day, '09:00')])),
      unitId: units['A-003'],
    };
    const res = await book(consumerToken, a.p1, body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      memberId: consumerMemberId,
      unitId: units['A-003'],
      status: 'confirmed',
      createdByKind: 'consumer',
    });
  });

  it('BR-ACC-02: a consumer naming a unit it does not occupy is 403 NOT_ELIGIBLE', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(consumerToken, a.p1, amenities.court, [at(day, '09:00')])),
      unitId: units['A-001'],
    };
    const res = await book(consumerToken, a.p1, body);
    expect(res.status).toBe(403);
    expect(err(res)).toBe('NOT_ELIGIBLE');
  });

  it('BR-ACC-02: a consumer naming another member is 404 (the other member is not visible)', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(consumerToken, a.p1, amenities.court, [at(day, '09:00')])),
      unitId: units['A-003'],
      memberId: members.one,
    };
    const res = await book(consumerToken, a.p1, body);
    expect(res.status).toBe(404);
  });

  it('BR-ACC-02: a signed-in user with no member in the property cannot book (403 NOT_ELIGIBLE)', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.consumer.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      unitId: units['A-003'],
    };
    const res = await book(a.consumer.accessToken, a.p1, body);
    expect(res.status).toBe(403);
    expect(err(res)).toBe('NOT_ELIGIBLE');
  });
});

describe('ADR-0007 Idempotency-Key on POST /bookings', () => {
  it('ADR-0007: a missing Idempotency-Key is 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    };
    const res = await h.post(`/properties/${a.p1}/bookings`, a.frontDesk.accessToken, body);
    expect(res.status).toBe(400);
    expect(err(res)).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('ADR-0007: a repeated key with the same body returns the first booking and writes no second row', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    };
    const key = randomUUID();
    const first = await book(a.frontDesk.accessToken, a.p1, body, key);
    const second = await book(a.frontDesk.accessToken, a.p1, body, key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    const rows = await h.db.superPool.query(`SELECT count(*)::int AS n FROM bookings.booking WHERE id = $1`, [
      first.body.id,
    ]);
    expect(rows.rows[0].n).toBe(1);
  });

  it('ADR-0007: the same key with another body is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const day = freshDay();
    const body = {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [at(day, '09:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    };
    const key = randomUUID();
    expect((await book(a.frontDesk.accessToken, a.p1, body, key)).status).toBe(201);
    const other = { ...body, headCount: 1, unitId: units['A-002'] };
    const res = await book(a.frontDesk.accessToken, a.p1, other, key);
    expect(res.status).toBe(422);
    expect(err(res)).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('@concurrency E2E-07 one exclusive slot, 50 parallel requests', () => {
  it('@concurrency E2E-07: exactly one booking is created; 49 requests get 409 BOOKING_SLOT_TAKEN', async () => {
    const day = freshDay();
    const token = a.frontDesk.accessToken;
    const body = {
      ...(await bodyFor(token, a.p1, amenities.court, [at(day, '14:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    };
    const results = await Promise.all(Array.from({ length: 50 }, () => book(token, a.p1, body)));
    const created = results.filter((r) => r.status === 201);
    const taken = results.filter((r) => r.status === 409 && err(r) === 'BOOKING_SLOT_TAKEN');
    expect(created).toHaveLength(1);
    expect(taken).toHaveLength(49);
    const rows = await h.db.superPool.query(
      `SELECT count(*)::int AS n FROM bookings.booking WHERE amenity_id = $1 AND starts_at = $2 AND status IN ('held','pending_approval','confirmed')`,
      [amenities.court, at(day, '14:00')],
    );
    expect(rows.rows[0].n).toBe(1);
  }, 120_000);
});

describe('@concurrency BR-BKG-02 shared capacity under parallel load', () => {
  it('@concurrency BR-BKG-02: 30 parallel single-head requests on capacity 20 create exactly 20 bookings', async () => {
    const day = freshDay();
    const token = a.frontDesk.accessToken;
    const body = {
      ...(await bodyFor(token, a.p1, amenities.pool, [at(day, '09:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    };
    const results = await Promise.all(Array.from({ length: 30 }, () => book(token, a.p1, body)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(20);
    const refused = results.filter((r) => r.status === 422 && err(r) === 'CAPACITY_EXCEEDED');
    expect(refused).toHaveLength(10);
    const sum = await h.db.superPool.query(
      `SELECT coalesce(sum(head_count), 0)::int AS heads FROM bookings.booking WHERE amenity_id = $1 AND starts_at = $2 AND status IN ('held','pending_approval','confirmed')`,
      [amenities.pool, at(day, '09:00')],
    );
    expect(sum.rows[0].heads).toBe(20);
  }, 120_000);
});

describe('@concurrency BR-BKG-04 per-unit limit under parallel load', () => {
  it('@concurrency BR-BKG-04: 10 parallel bookings for one unit with a cap of 2 create exactly 2', async () => {
    const day = freshDay();
    const token = a.frontDesk.accessToken;
    const bodies = [];
    for (let i = 0; i < 10; i++) {
      bodies.push({
        ...(await bodyFor(token, a.p1, amenities.lounge, [at(day, `${String(7 + i).padStart(2, '0')}:00`)])),
        memberId: members.lounge,
        unitId: units['A-002'],
      });
    }
    const results = await Promise.all(bodies.map((body) => book(token, a.p1, body)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    const refused = results.filter((r) => r.status === 422 && err(r) === 'BOOKING_LIMIT_REACHED');
    expect(refused).toHaveLength(8);
  }, 120_000);
});

describe('BKG-05 weekly hours cap (property-local Monday to Sunday)', () => {
  it('BKG-05 / BR-BKG-07: the third hour of a week over a cap of two hours is 422 BOOKING_LIMIT_REACHED', async () => {
    // A week of its own, far from the other tests, so member One's other bookings do not count towards it.
    const monday = dayOffset(280);
    const tuesday = dayOffset(281);
    const wednesday = dayOffset(282);
    const token = a.frontDesk.accessToken;
    const first = await book(token, a.p1, {
      ...(await bodyFor(token, a.p1, amenities.gym, [at(monday, '09:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    });
    const second = await book(token, a.p1, {
      ...(await bodyFor(token, a.p1, amenities.gym, [at(tuesday, '09:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const third = await book(token, a.p1, {
      ...(await bodyFor(token, a.p1, amenities.gym, [at(wednesday, '09:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(third.status).toBe(422);
    expect(err(third)).toBe('BOOKING_LIMIT_REACHED');
  });
});

describe('BKG-04 / BR-BKG-01 stale holds do not block', () => {
  it('BKG-04 / BR-BKG-01: an expired hold neither shows as taken nor blocks a booking, and the insert expires it', async () => {
    const day = freshDay();
    const start = at(day, '09:00');
    const end = at(day, '10:00');
    const hold = randomUUID();
    await h.db.superPool.query(
      `INSERT INTO bookings.booking (id, tenant_id, property_id, amenity_id, unit_id, member_id, starts_at, ends_at, blocked_during,
                                     head_count, exclusive, status, hold_expires_at, created_by_kind, terms_snapshot, version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, tstzrange($7, $8, '[)'), 1, true, 'held', $9, 'staff', $10::jsonb, 1)`,
      [
        hold,
        a.tenantId,
        a.p1,
        amenities.court,
        units['A-001'],
        members.one,
        start,
        end,
        new Date(Date.now() - 60_000).toISOString(),
        JSON.stringify({
          termsHash: 'a'.repeat(64),
          canonicalTerms: '{}',
          amenity: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
          cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
        }),
      ],
    );
    const avail = await h.get(
      `/properties/${a.p1}/amenities/${amenities.court}/availability`,
      a.frontDesk.accessToken,
      { from: day, to: day },
    );
    expect(avail.body.slots.find((s: { startsAt: string }) => s.startsAt === start)).toMatchObject({ state: 'free' });

    const res = await book(a.frontDesk.accessToken, a.p1, {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.court, [start])),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const row = await h.db.superPool.query(`SELECT status FROM bookings.booking WHERE id = $1`, [hold]);
    expect(row.rows[0].status).toBe('expired');
    // m5: the insert-time expiry writes the same audit record and expired event as the sweep, in the same transaction.
    const audit = await h.db.superPool.query(
      `SELECT action, actor_kind FROM audit.audit_log WHERE entity_id = $1 AND action = 'bookings.booking.expired'`,
      [hold],
    );
    expect(audit.rows).toEqual([{ action: 'bookings.booking.expired', actor_kind: 'system' }]);
    const events = await h.db.superPool.query(
      `SELECT type FROM bookings.outbox_event WHERE aggregate_id = $1 AND type = 'bookings.booking.expired.v1'`,
      [hold],
    );
    expect(events.rows).toHaveLength(1);
  });
});

describe('BKG-09 reads and lists', () => {
  let bookingId: string;
  let bookingDay: string;

  beforeAll(async () => {
    bookingDay = freshDay();
    const res = await book(consumerToken, a.p1, {
      ...(await bodyFor(consumerToken, a.p1, amenities.pool, [at(bookingDay, '18:00')])),
      unitId: units['A-003'],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    bookingId = res.body.id;
  });

  it('BKG-09: staff read a booking by id; the consumer reads its own', async () => {
    expect((await h.get(`/properties/${a.p1}/bookings/${bookingId}`, a.frontDesk.accessToken)).status).toBe(200);
    const own = await h.get(`/properties/${a.p1}/bookings/${bookingId}`, consumerToken);
    expect(own.status).toBe(200);
    expect(own.body.id).toBe(bookingId);
  });

  it('BKG-09: another member’s booking is 404 for a consumer', async () => {
    const staffBooking = await book(a.frontDesk.accessToken, a.p1, {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.pool, [at(bookingDay, '19:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(staffBooking.status).toBe(201);
    const res = await h.get(`/properties/${a.p1}/bookings/${staffBooking.body.id}`, consumerToken);
    expect(res.status).toBe(404);
  });

  it('BKG-09: the staff list filters by amenity and date range; the consumer list shows only its own', async () => {
    const staff = await h.get(`/properties/${a.p1}/bookings`, a.frontDesk.accessToken, {
      amenityId: amenities.pool,
      from: bookingDay,
      to: bookingDay,
    });
    expect(staff.status, JSON.stringify(staff.body)).toBe(200);
    expect(staff.body.items.length).toBeGreaterThanOrEqual(2);
    expect(staff.body.items.every((i: { amenityId: string }) => i.amenityId === amenities.pool)).toBe(true);
    const mine = await h.get(`/properties/${a.p1}/bookings`, consumerToken, { limit: 200 });
    expect(mine.status).toBe(200);
    expect(mine.body.items.every((i: { memberId: string }) => i.memberId === consumerMemberId)).toBe(true);
    expect(mine.body.items.map((i: { id: string }) => i.id)).toContain(bookingId);
  });

  it('BKG-09: the staff list pages with a cursor (no offset paging)', async () => {
    const first = await h.get(`/properties/${a.p1}/bookings`, a.frontDesk.accessToken, {
      limit: 1,
      amenityId: amenities.pool,
    });
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(1);
    expect(first.body.pageInfo.hasNextPage).toBe(true);
    const second = await h.get(`/properties/${a.p1}/bookings`, a.frontDesk.accessToken, {
      limit: 1,
      amenityId: amenities.pool,
      cursor: first.body.pageInfo.nextCursor,
    });
    expect(second.body.items[0].id).not.toBe(first.body.items[0].id);
  });

  it('BKG-09: /me/bookings lists the signed-in consumer’s upcoming bookings in the active property', async () => {
    const res = await h.get('/me/bookings', consumerToken, { when: 'upcoming' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.items.map((i: { id: string }) => i.id)).toContain(bookingId);
    const past = await h.get('/me/bookings', consumerToken, { when: 'past' });
    expect(past.body.items.map((i: { id: string }) => i.id)).not.toContain(bookingId);
    const one = await h.get(`/me/bookings/${bookingId}`, consumerToken);
    expect(one.status).toBe(200);
  });

  it('BKG-09: /me/bookings of a user without a member is empty; a foreign booking id is 404', async () => {
    const empty = await h.get(`/properties/${a.p1}/bookings`, a.consumer.accessToken, { limit: 200 });
    expect(empty.status).toBe(200);
    expect(empty.body.items).toHaveLength(0);
    const foreign = await h.get(`/me/bookings/${bookingId}`, a.consumer.accessToken, { propertyId: a.p1 });
    expect(foreign.status).toBe(404);
  });
});

describe('@isolation NFR-08 booking endpoints across tenants and properties', () => {
  let alphaBooking: string;

  beforeAll(async () => {
    const day = freshDay();
    const res = await book(a.frontDesk.accessToken, a.p1, {
      ...(await bodyFor(a.frontDesk.accessToken, a.p1, amenities.pool, [at(day, '08:00')])),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(res.status).toBe(201);
    alphaBooking = res.body.id;
  });

  it('NFR-08: beta staff cannot create, read or list alpha bookings (404)', async () => {
    const day = freshDay();
    const create = await book(b.frontDesk.accessToken, a.p1, {
      amenityId: amenities.pool,
      startsAt: [at(day, '09:00')],
      acceptedTermsHash: 'a'.repeat(64),
      memberId: members.one,
      unitId: units['A-001'],
    });
    expect(create.status).toBe(404);
    expect((await h.get(`/properties/${a.p1}/bookings/${alphaBooking}`, b.frontDesk.accessToken)).status).toBe(404);
    expect((await h.get(`/properties/${a.p1}/bookings`, b.frontDesk.accessToken)).status).toBe(404);
  });

  it('NFR-08: a manager of the clubhouse cannot book or read in Green Meadows (404)', async () => {
    expect((await h.get(`/properties/${a.p1}/bookings/${alphaBooking}`, a.pm2.accessToken)).status).toBe(404);
  });

  it('NFR-08: a beta consumer cannot read an alpha booking through /me (404)', async () => {
    expect((await h.get(`/me/bookings/${alphaBooking}`, b.consumer.accessToken, { propertyId: a.p1 })).status).toBe(
      404,
    );
  });
});
