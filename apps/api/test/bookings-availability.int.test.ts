import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { auditRows, buildWorld, type TenantWorld, type World } from './support/world';
import { putAmenityWrite, zeroRatedBookingHead } from './support/amenity';

/**
 * I3 slice 2: availability (BKG-01, BKG-05 view) and quotes (BKG-02), with BR-BKG-07 timezone rules. Every endpoint
 * has happy path, validation, permission, tenant and property isolation cases.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;

/** A day far enough ahead that minimum notice and the advance window never interfere. */
// Monday ~3 weeks ahead, so the weekday rates (not the weekend ones) apply to DAY; DAY2 is the Tuesday after.
const NEXT_MONDAY = (() => {
  const d = new Date(Date.now() + 20 * 86_400_000);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
})();
const DAY = NEXT_MONDAY;
const DAY2 = new Date(new Date(`${NEXT_MONDAY}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10);
/** 09:00 Asia/Kolkata on DAY is 03:30 UTC. */
const at = (day: string, hhmm: string) => {
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  const utc = new Date(`${day}T00:00:00Z`).getTime() + (hh! * 60 + mm! - 330) * 60_000;
  return new Date(utc).toISOString();
};

const ALL_DAYS = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '06:00', closes: '22:00' }));

let court: string;
let pool: string;
let stopped: string;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  const tok = a.pm.accessToken;
  court = (
    await h.post(`/properties/${a.p1}/amenities`, tok, {
      name: 'Badminton Court',
      category: 'Sports court',
      mode: 'exclusive',
      slotMinutes: 60,
      bufferMinutes: 0,
    })
  ).body.id;
  pool = (
    await h.post(`/properties/${a.p1}/amenities`, tok, {
      name: 'Splash Pool',
      category: 'Pool',
      mode: 'shared',
      capacity: 20,
      slotMinutes: 60,
      bufferMinutes: 0,
    })
  ).body.id;
  stopped = (
    await h.post(`/properties/${a.p1}/amenities`, tok, {
      name: 'Closed Gym Room',
      category: 'Gym',
      mode: 'exclusive',
      status: 'under_maintenance',
    })
  ).body.id;
  await putAmenityWrite(h, `/properties/${a.p1}/amenities/${court}/schedule`, tok, { windows: ALL_DAYS });
  await putAmenityWrite(h, `/properties/${a.p1}/amenities/${pool}/schedule`, tok, { windows: ALL_DAYS });
  await putAmenityWrite(h, `/properties/${a.p1}/amenities/${stopped}/schedule`, tok, { windows: ALL_DAYS });
  await putAmenityWrite(h, `/properties/${a.p1}/amenities/${court}/price-rules`, tok, {
    basis: 'per_slot',
    standard: '50000',
    weekend: '70000',
    peak: { weekdays: [1, 2, 3, 4, 5], from: '18:00', to: '20:00', amount: '80000' },
    deposit: '100000',
    chargeHeadId: await zeroRatedBookingHead(h, a.p1, a.admin.accessToken),
  });
  await putAmenityWrite(h, `/properties/${a.p1}/amenities/${pool}/price-rules`, tok, { basis: 'free', standard: '0' });
}, 240_000);
afterAll(async () => {
  await h?.close();
});

const avail = (token: string, propertyId: string, amenityId: string, query: Record<string, string>) =>
  h.get(`/properties/${propertyId}/amenities/${amenityId}/availability`, token, query);

describe('BKG-01 availability view (day or week)', () => {
  it('BKG-01: a day lists every slot of the schedule in the property timezone, all free on a quiet day', async () => {
    const res = await avail(a.consumer.accessToken, a.p1, court, { from: DAY, to: DAY });
    expect(res.status).toBe(200);
    expect(res.body.timezone).toBe('Asia/Kolkata');
    expect(res.body.slots).toHaveLength(16); // 06:00 to 22:00, one-hour slots
    expect(res.body.slots[0]).toMatchObject({
      startsAt: at(DAY, '06:00'),
      endsAt: at(DAY, '07:00'),
      state: 'free',
      reason: null,
      remainingCapacity: null,
    });
  });

  it('BKG-01: a week view spans consecutive days in one list', async () => {
    const res = await avail(a.consumer.accessToken, a.p1, court, { from: DAY, to: DAY2 });
    expect(res.body.slots).toHaveLength(32);
  });

  it('BR-BKG-02: a shared amenity reports the remaining capacity of each slot', async () => {
    const res = await avail(a.consumer.accessToken, a.p1, pool, { from: DAY, to: DAY });
    expect(res.body).toMatchObject({ mode: 'shared', capacity: 20 });
    expect(res.body.slots[0]).toMatchObject({ state: 'free', remainingCapacity: 20 });
  });

  it('AMN-01: a maintenance amenity shows every slot as unavailable with reason maintenance; consumers see it', async () => {
    const res = await avail(a.consumer.accessToken, a.p1, stopped, { from: DAY, to: DAY });
    expect(res.status).toBe(200);
    expect(
      res.body.slots.every(
        (s: { state: string; reason: string }) => s.state === 'unavailable' && s.reason === 'maintenance',
      ),
    ).toBe(true);
  });

  it('AMN-03: a blackout blocks the slots it overlaps (reason blackout)', async () => {
    const blk = await h.post(`/properties/${a.p1}/amenities/${court}/blackouts`, a.pm.accessToken, {
      startsAt: at(DAY, '09:00'),
      endsAt: at(DAY, '10:00'),
      reason: 'Net repair',
    });
    expect(blk.status).toBe(201);
    const res = await avail(a.frontDesk.accessToken, a.p1, court, { from: DAY, to: DAY });
    const nine = res.body.slots.find((s: { startsAt: string }) => s.startsAt === at(DAY, '09:00'));
    expect(nine).toMatchObject({ state: 'unavailable', reason: 'blackout' });
    await h.del(`/properties/${a.p1}/amenities/${court}/blackouts/${blk.body.id}`, a.pm.accessToken);
  });

  it('BR-BKG-07: days in the past are unavailable with reason past', async () => {
    const res = await avail(a.consumer.accessToken, a.p1, court, { from: '2020-01-06', to: '2020-01-06' });
    expect(res.body.slots.every((s: { reason: string }) => s.reason === 'past')).toBe(true);
  });

  it('API-08: a reversed range or more than 31 days is refused (400)', async () => {
    expect((await avail(a.consumer.accessToken, a.p1, court, { from: DAY2, to: DAY })).status).toBe(400);
    expect((await avail(a.consumer.accessToken, a.p1, court, { from: '2030-01-01', to: '2030-03-01' })).status).toBe(
      400,
    );
    expect((await avail(a.consumer.accessToken, a.p1, court, { from: 'tomorrow', to: DAY })).status).toBe(400);
  });

  it('AMN-01: a hidden amenity is not found for a consumer (404) and is for staff (200)', async () => {
    const hidden = (
      await h.post(`/properties/${a.p1}/amenities`, a.pm.accessToken, {
        name: 'Secret Studio',
        category: 'Studio',
        mode: 'exclusive',
        status: 'hidden',
      })
    ).body.id;
    expect((await avail(a.consumer.accessToken, a.p1, hidden, { from: DAY, to: DAY })).status).toBe(404);
    expect((await avail(a.frontDesk.accessToken, a.p1, hidden, { from: DAY, to: DAY })).status).toBe(200);
  });

  it('NFR-08: another tenant or sibling property cannot read availability (404, attempt logged)', async () => {
    expect((await avail(b.admin.accessToken, a.p1, court, { from: DAY, to: DAY })).status).toBe(404);
    expect((await avail(a.pm2.accessToken, a.p1, court, { from: DAY, to: DAY })).status).toBe(404);
    const logged = await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [a.pm2.userId]);
    expect(logged.length).toBeGreaterThan(0);
  });

  it('NFR-08: an amenity id of another property is not found through this property', async () => {
    expect((await avail(a.pm2.accessToken, a.p2, court, { from: DAY, to: DAY })).status).toBe(404);
  });
});

describe('BKG-02 quotes', () => {
  const quote = (token: string, body: Record<string, unknown>) =>
    h.post(`/properties/${a.p1}/bookings/quote`, token, body);

  it('BKG-02: a quote shows the fee, zero tax, the deposit and a terms hash for consecutive slots (200)', async () => {
    const res = await quote(a.consumer.accessToken, {
      amenityId: court,
      startsAt: [at(DAY, '10:00'), at(DAY, '11:00')],
      headCount: 1,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      amenityId: court,
      currency: 'INR',
      fee: '100000',
      tax: '0',
      deposit: '100000',
      total: '200000',
      requiresPayment: true,
      rulesText: null,
    });
    expect(res.body.termsHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.slots).toHaveLength(2);
    expect(res.body.cancellationPolicy).toEqual([
      { hoursBefore: 24, refundPercent: 100 },
      { hoursBefore: 0, refundPercent: 0 },
    ]);
  });

  it('BKG-02: the same selection gives the same terms hash, and a price change gives a new one', async () => {
    const body = { amenityId: court, startsAt: [at(DAY, '12:00')], headCount: 1 };
    const first = await quote(a.consumer.accessToken, body);
    const second = await quote(a.consumer.accessToken, body);
    expect(second.body.termsHash).toBe(first.body.termsHash);
    await putAmenityWrite(h, `/properties/${a.p1}/amenities/${court}/price-rules`, a.pm.accessToken, {
      basis: 'per_slot',
      standard: '50001',
      weekend: '70000',
      peak: { weekdays: [1, 2, 3, 4, 5], from: '18:00', to: '20:00', amount: '80000' },
      deposit: '100000',
    });
    const changed = await quote(a.consumer.accessToken, body);
    expect(changed.body.termsHash).not.toBe(first.body.termsHash);
    await putAmenityWrite(h, `/properties/${a.p1}/amenities/${court}/price-rules`, a.pm.accessToken, {
      basis: 'per_slot',
      standard: '50000',
      weekend: '70000',
      peak: { weekdays: [1, 2, 3, 4, 5], from: '18:00', to: '20:00', amount: '80000' },
      deposit: '100000',
    });
  });

  it('AMN-04: a peak slot is priced at the peak rate and a free amenity quotes zero with no payment', async () => {
    const peak = await quote(a.consumer.accessToken, { amenityId: court, startsAt: [at(DAY, '18:00')], headCount: 1 });
    expect(peak.status).toBe(200);
    expect(peak.body.slots[0]).toMatchObject({ rateKind: 'peak', amount: '80000' });
    const free = await quote(a.consumer.accessToken, { amenityId: pool, startsAt: [at(DAY, '10:00')], headCount: 4 });
    expect(free.body).toMatchObject({ fee: '0', deposit: '0', total: '0', requiresPayment: false });
  });

  it('BR-BKG-02: a shared head count is checked against capacity (400 for zero, over capacity)', async () => {
    const zero = await quote(a.consumer.accessToken, { amenityId: pool, startsAt: [at(DAY, '10:00')], headCount: 0 });
    expect(zero.status).toBe(400);
    const over = await quote(a.consumer.accessToken, { amenityId: pool, startsAt: [at(DAY, '10:00')], headCount: 21 });
    expect(over.status).toBe(400);
    const exclusive = await quote(a.consumer.accessToken, {
      amenityId: court,
      startsAt: [at(DAY, '10:00')],
      headCount: 2,
    });
    expect(exclusive.status).toBe(400);
  });

  it('BKG-01: a start that is not on the grid, a gap between slots, or no slot is refused (422 SLOT_UNAVAILABLE)', async () => {
    const offGrid = await quote(a.consumer.accessToken, {
      amenityId: court,
      startsAt: [at(DAY, '10:30')],
      headCount: 1,
    });
    expect(offGrid.status).toBe(422);
    expect(offGrid.body.error.code).toBe('SLOT_UNAVAILABLE');
    const gap = await quote(a.consumer.accessToken, {
      amenityId: court,
      startsAt: [at(DAY, '10:00'), at(DAY, '12:00')],
      headCount: 1,
    });
    expect(gap.status).toBe(422);
    const none = await quote(a.consumer.accessToken, { amenityId: court, startsAt: [], headCount: 1 });
    expect(none.status).toBe(400);
  });

  it('BR-BKG-07: a slot inside a blackout or in the past is refused (422 SLOT_UNAVAILABLE with the reason)', async () => {
    const blk = await h.post(`/properties/${a.p1}/amenities/${court}/blackouts`, a.pm.accessToken, {
      startsAt: at(DAY, '14:00'),
      endsAt: at(DAY, '15:00'),
      reason: 'Blocked for quote test',
    });
    const blocked = await quote(a.consumer.accessToken, {
      amenityId: court,
      startsAt: [at(DAY, '14:00')],
      headCount: 1,
    });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.details[0]).toMatchObject({ reason: 'blackout' });
    await h.del(`/properties/${a.p1}/amenities/${court}/blackouts/${blk.body.id}`, a.pm.accessToken);
    const past = await quote(a.consumer.accessToken, {
      amenityId: court,
      startsAt: ['2020-01-06T06:30:00.000Z'],
      headCount: 1,
    });
    expect(past.status).toBe(422);
  });

  it('AMN-01: a quote for an amenity under maintenance or hidden is refused (422) and a hidden one is not found for consumers', async () => {
    const maint = await quote(a.consumer.accessToken, {
      amenityId: stopped,
      startsAt: [at(DAY, '10:00')],
      headCount: 1,
    });
    expect(maint.status).toBe(422);
    const hidden = (
      await h.post(`/properties/${a.p1}/amenities`, a.pm.accessToken, {
        name: 'Hidden Quote Room',
        category: 'Studio',
        mode: 'exclusive',
        status: 'hidden',
      })
    ).body.id;
    const res = await quote(a.consumer.accessToken, { amenityId: hidden, startsAt: [at(DAY, '10:00')], headCount: 1 });
    expect(res.status).toBe(404);
  });

  it('BKG-02: quotes need a valid body and an amenity id (400); another tenant or property gets 404', async () => {
    expect((await quote(a.consumer.accessToken, { amenityId: 'nope', startsAt: [at(DAY, '10:00')] })).status).toBe(400);
    expect((await quote(a.consumer.accessToken, { amenityId: court, startsAt: ['not a time'] })).status).toBe(400);
    expect(
      (await quote(b.admin.accessToken, { amenityId: court, startsAt: [at(DAY, '10:00')], headCount: 1 })).status,
    ).toBe(404);
    expect(
      (
        await h.post(`/properties/${a.p2}/bookings/quote`, a.pm2.accessToken, {
          amenityId: court,
          startsAt: [at(DAY, '10:00')],
          headCount: 1,
        })
      ).status,
    ).toBe(404);
  });

  it('BKG-02: quoting is read-only: no booking row exists afterwards', async () => {
    const rows = await h.db.superPool.query(`SELECT count(*)::int AS n FROM bookings.booking WHERE amenity_id = $1`, [
      court,
    ]);
    expect(rows.rows[0].n).toBe(0);
  });
});
