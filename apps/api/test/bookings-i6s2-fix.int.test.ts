import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { putAmenityWrite } from './support/amenity';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, makeProperty, newGstin, newKey, postInvoice, sql, type PropertyFixture } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { csvPost } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 2 fix pass over HTTP and PostgreSQL (BKG-02, AMN-04, BR-ACC-02, BR-MNY-02, OQ-40, OQ-94, OQ-208, OQ-213,
 * OQ-228, OQ-230, OQ-232, owner rulings R11 and R12, fixes F1 to F12). Receivables decides which credit a consumer sees
 * (active occupant now, active member, billing enabled); a paid amenity with billing disabled is 403 MODULE_DISABLED;
 * creation answers its slot decisions before a price refusal; the quote checks the unit on the first slot's day; terms v2
 * covers the line description and the round-off setting; the interim paid refusal states the priced total; a selection
 * above 9,999,999,999 paise is 422 BOOKING_AMOUNT_TOO_LARGE. The contract-tester's probe cases are committed here: quotes
 * equal invoices for weekend, peak, per-hour, per-head and deposit-only pricing, the IST day boundary of onDate, credit
 * scoping (reversed lot, coversTotal boundary, ex-occupant, suspended member, co-occupant, member account), a rule edited
 * between pricing and the booking transaction, a client-rebuilt v2 hash and the server-side tamper matrix. Synthetic data.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let fx: PropertyFixture;
let P: string;
let other: PropertyFixture;
const heads: Record<string, string> = {};
let owner: string; // owner of Q-001
let coOccupant: string; // tenant occupant of Q-001
let neighbour: string; // owner of Q-002
let leaver: string; // owner of Q-003, whose occupancy ends
let suspended: string; // owner of Q-004, suspended
let elsewhere: string; // a resident of the other property

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const ALL_DAYS = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '06:00', closes: '22:00' }));
let nextDay = 0;
/** A property-local day 2 to 21 days ahead (paid holds are refused in this slice, so days may repeat). */
const freshDay = () => {
  const d = new Date(`${todayIst(h)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 2 + (nextDay++ % 20));
  return d.toISOString().slice(0, 10);
};
/** The next date at least 2 days ahead whose ISO weekday is `wd` (1 Monday to 7 Sunday). */
const dayOfWeek = (wd: number) => {
  const d = new Date(`${todayIst(h)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 2);
  while (((d.getUTCDay() + 6) % 7) + 1 !== wd) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
const daysAhead = (n: number) => {
  const d = new Date(`${todayIst(h)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const at = (day: string, hhmm: string) => {
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  return new Date(new Date(`${day}T00:00:00Z`).getTime() + (hh * 60 + mm - 330) * 60_000).toISOString();
};
const quote = (token: string | null, propertyId: string, body: object, query: Record<string, string> = {}) =>
  h.req('post', `/properties/${propertyId}/bookings/quote`, { token, body, query });
const book = (token: string, propertyId: string, body: object, key = newKey(h)) =>
  h.req('post', `/properties/${propertyId}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });
const bodyFor = (amenityId: string, day = freshDay(), extra: object = {}, times = ['10:00']) => ({
  amenityId,
  startsAt: times.map((t) => at(day, t)),
  headCount: 1,
  ...extra,
});
type Res = { status: number; body: { error?: { code?: string; details?: { field?: string; code?: string }[] } } };
const reasonOf = (res: Res) => res.body.error?.details?.find((d) => d.field === 'reason')?.code;

/** F11 (contract-tester m2): allocation priorities from a module counter, never Math.random(). */
let nextPriority = 600;
async function newHead(propertyId: string, token: string, over: Record<string, unknown> = {}): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/charge-heads`, token, {
    name: `Fix booking ${nextPriority} ${h.ids.next().slice(-6)}`,
    taxRateBp: 1800,
    hsnSac: '999652',
    ledgerCode: 'GL-4400',
    allocationPriority: nextPriority++,
    ...over,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function newAmenity(
  propertyId: string,
  token: string,
  price: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/amenities`, token, {
    name: `Fix ${h.ids.next().slice(-6)}`,
    category: 'Hall',
    mode: 'exclusive',
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const base = `/properties/${propertyId}/amenities/${id}`;
  expect((await putAmenityWrite(h, `${base}/schedule`, token, { windows: ALL_DAYS })).status).toBe(200);
  const priced = await putAmenityWrite(h, `${base}/price-rules`, token, price);
  expect(priced.status, JSON.stringify(priced.body)).toBe(200);
  return id;
}

async function setRule(propertyId: string, amenityId: string, price: Record<string, unknown>) {
  const r = await putAmenityWrite(h, `/properties/${propertyId}/amenities/${amenityId}/price-rules`, admin, price);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

async function patchHead(propertyId: string, id: string, body: Record<string, unknown>) {
  const cur = await h.get(`/properties/${propertyId}/charge-heads/${id}`, admin);
  const r = await h.patch(`/properties/${propertyId}/charge-heads/${id}`, admin, {
    version: cur.body.version,
    ...body,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

async function setRoundOff(propertyId: string, on: boolean) {
  const s = await h.get(`/properties/${propertyId}/billing-settings`, admin);
  const r = await h.patch(`/properties/${propertyId}/billing-settings`, admin, {
    version: s.body.version,
    roundOffEnabled: on,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

let mobile = 6100;
/** A resident imported with an occupancy of `unitCode` (or a member number in a property without units), signed in. */
async function consumerFor(
  propertyId: string,
  unitCode: string | null,
  name: string,
  type = 'owner',
  primary = 'yes',
): Promise<string> {
  const number = `+9198000${String(++mobile).padStart(5, '0')}`;
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const row =
    unitCode === null
      ? `${name},${number},,en,F-${mobile},,,,,`
      : `${name},${number},,en,,${unitCode},${type},2026-01-01,,${primary}`;
  const imp = await csvPost(
    h,
    `/properties/${propertyId}/members/import?invite=true`,
    admin,
    `${header}\r\n${row}\r\n`,
  );
  expect(imp.status, JSON.stringify(imp.body)).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, number, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId });
}

const occupancyOf = async (propertyId: string, unitId: string, type: string) =>
  (
    await sql<{ member_id: string; id: string; version: number }>(
      h,
      `SELECT member_id, id, version FROM residency.occupancy
        WHERE property_id = $1 AND unit_id = $2 AND type = $3 ORDER BY created_at DESC LIMIT 1`,
      [propertyId, unitId, type],
    )
  )[0]!;

/** Every row a refused request must not leave. */
async function counts(tenantId: string, amenityId: string) {
  const [r] = await sql<Record<string, string>>(
    h,
    `SELECT (SELECT count(*) FROM bookings.booking WHERE amenity_id = $2)::text AS holds,
            (SELECT count(*) FROM bookings.outbox_event WHERE tenant_id = $1)::text AS outbox,
            (SELECT count(*) FROM audit.audit_log WHERE tenant_id = $1 AND action LIKE 'bookings.booking.%')::text AS audit,
            (SELECT count(*) FROM bookings.idempotency_key WHERE tenant_id = $1)::text AS keys`,
    [tenantId, amenityId],
  );
  return r!;
}

/** The usable credit of an account straight from the lots (original less applications, reversed lots excluded). */
const usableSql = async (accountId: string) =>
  (
    await sql<{ usable: string }>(
      h,
      `SELECT COALESCE(SUM(l.original_minor - COALESCE((SELECT SUM(x.amount_minor) FROM receivables.credit_application x
                                                        WHERE x.lot_id = l.id), 0)), 0)::text AS usable
         FROM receivables.advance_credit l
        WHERE l.account_id = $1
          AND NOT EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id)`,
      [accountId],
    )
  )[0]!.usable;

async function cash(propertyId: string, accountId: string, amount: number) {
  const res = await h.req('post', `/properties/${propertyId}/payments/offline`, {
    token: admin,
    body: { accountId, mode: 'cash', amountMinor: amount, paymentDate: todayIst(h) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

/** An invoice on a unit and a cash payment that leaves `credit` of advance credit on the unit account. */
async function creditUnit(propertyId: string, unitId: string, credit: number) {
  const line = { chargeHeadId: heads.r0, description: 'Fixture levy', amountMinor: 1000 };
  expect((await postInvoice(h, admin, propertyId, { target: { unitId }, lines: [line] })).status).toBe(201);
  await cash(propertyId, (await accountOf(h, propertyId, unitId))!.id, 1000 + credit);
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  fx = await makeProperty(h, admin, 'S2 Fix', { unitCodes: ['Q-001', 'Q-002', 'Q-003', 'Q-004', 'Q-005', 'Q-006'] });
  P = fx.id;
  for (const r of [0, 500, 1200, 1800, 2800])
    heads[`r${r}`] = await newHead(P, admin, { taxRateBp: r, hsnSac: r === 0 ? null : '999652' });
  owner = await consumerFor(P, 'Q-001', 'Fix Owner One');
  coOccupant = await consumerFor(P, 'Q-001', 'Fix Tenant One', 'tenant_occupant', 'no');
  neighbour = await consumerFor(P, 'Q-002', 'Fix Owner Two');
  leaver = await consumerFor(P, 'Q-003', 'Fix Leaver');
  suspended = await consumerFor(P, 'Q-004', 'Fix Suspended');
  other = await makeProperty(h, admin, 'S2 Fix Other');
  elsewhere = await consumerFor(other.id, 'Q-001', 'Fix Elsewhere');
  // Q-001: an invoice of 10.00 and cash of 3,830.00 leave 3,820.00 of advance credit.
  await creditUnit(P, fx.units['Q-001']!, 382_000);
}, 900_000);

afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

describe('BKG-02 / BR-MNY-02 (F12): quotes of every price basis equal an invoice posted with the same lines', () => {
  const cases: {
    name: string;
    rate: string;
    price: Record<string, unknown>;
    extra?: Record<string, unknown>;
    day?: () => string;
    times?: string[];
    heads?: number;
    noHead?: boolean;
    kinds: string[];
  }[] = [
    {
      name: 'weekend at 28 per cent',
      rate: 'r2800',
      price: { basis: 'per_slot', standard: '100000', weekend: '133335' },
      day: () => dayOfWeek(6),
      kinds: ['weekend'],
    },
    {
      name: 'peak crossing at 18 per cent',
      rate: 'r1800',
      price: {
        basis: 'per_slot',
        standard: '100000',
        peak: { weekdays: [1, 2, 3, 4, 5], from: '18:00', to: '22:00', amount: '150049' },
      },
      day: () => dayOfWeek(3),
      times: ['17:00', '18:00', '19:00'],
      kinds: ['standard', 'peak', 'peak'],
    },
    {
      name: 'per hour over 90 minutes at 18 per cent',
      rate: 'r1800',
      price: { basis: 'per_hour', standard: '100001' },
      extra: { slotMinutes: 90 },
      times: ['09:00'],
      kinds: ['standard'],
    },
    {
      name: 'per head, three heads, at 18 per cent with a deposit',
      rate: 'r1800',
      price: { basis: 'per_head', standard: '33337', deposit: '50' },
      extra: { mode: 'shared', capacity: 10 },
      heads: 3,
      kinds: ['standard'],
    },
    {
      name: 'deposit only (no fee, no head)',
      rate: 'r1800',
      price: { basis: 'free', standard: '0', deposit: '500001' },
      noHead: true,
      kinds: ['standard'],
    },
  ];
  const amenities: Record<string, string> = {};
  for (const roundOff of [false, true]) {
    it.each(cases)(`BKG-02 / BR-MNY-02: $name, round-off ${roundOff}`, async (c) => {
      await setRoundOff(P, roundOff);
      try {
        amenities[c.name] ??= await newAmenity(
          P,
          admin,
          c.noHead ? c.price : { ...c.price, chargeHeadId: heads[c.rate] },
          c.extra ?? {},
        );
        const am = amenities[c.name]!;
        const q = await quote(admin, P, {
          ...bodyFor(am, c.day ? c.day() : freshDay(), {}, c.times ?? ['10:00']),
          headCount: c.heads ?? 1,
        });
        expect(q.status, JSON.stringify(q.body)).toBe(200);
        expectShape('BookingQuote', q.body, c.name);
        expect(q.body.slots.map((s: { rateKind: string }) => s.rateKind)).toEqual(c.kinds);
        const lines: unknown[] = [];
        if (q.body.fee !== '0')
          lines.push({ chargeHeadId: heads[c.rate], description: 'Booking fee', amountMinor: Number(q.body.fee) });
        if (q.body.deposit !== '0')
          lines.push({ description: 'Refundable deposit', taxRateBp: 0, amountMinor: Number(q.body.deposit) });
        const inv = await postInvoice(h, admin, P, { target: { unitId: fx.units['Q-006'] }, lines }, newKey(h));
        expect(inv.status, JSON.stringify(inv.body)).toBe(201);
        expect({ tax: q.body.tax, roundOff: q.body.roundOff, total: q.body.total }).toEqual({
          tax: String(inv.body.taxMinor),
          roundOff: String(inv.body.roundOffMinor),
          total: String(inv.body.totalMinor),
        });
        // F10: total is the sum of the lines plus the round-off.
        const sum = (q.body.lines as { amount: string }[]).reduce((s, l) => s + BigInt(l.amount), 0n);
        expect(BigInt(q.body.total)).toBe(sum + BigInt(q.body.roundOff));
        expect(q.body.charge.roundOffEnabled).toBe(roundOff);
        if (c.noHead)
          expect(q.body.charge).toMatchObject({
            chargeHeadId: null,
            taxRateBp: 0,
            hsnSac: null,
            lineDescription: null,
          });
      } finally {
        await setRoundOff(P, false);
      }
    });
  }

  it('OQ-232 (F12): a fee under 50 paise with round-off on is amount_not_postable on the quote and on creation, nothing written', async () => {
    const am = await newAmenity(P, admin, { basis: 'per_slot', standard: '1', chargeHeadId: heads.r1200 });
    await setRoundOff(P, true);
    try {
      const before = await counts(a.tenantId, am);
      const day = freshDay();
      const q = await quote(owner, P, bodyFor(am, day, { unitId: fx.units['Q-001'] }));
      expect(q.status, JSON.stringify(q.body)).toBe(422);
      expect([q.body.error.code, reasonOf(q)]).toEqual(['BOOKING_CHARGE_NOT_POSTABLE', 'amount_not_postable']);
      expectDocumented('quoteBooking', q, 'amount_not_postable');
      const made = await book(owner, P, {
        ...bodyFor(am, day),
        unitId: fx.units['Q-001'],
        acceptedTermsHash: 'a'.repeat(64),
      });
      expect([made.status, made.body.error.code, reasonOf(made)]).toEqual([
        422,
        'BOOKING_CHARGE_NOT_POSTABLE',
        'amount_not_postable',
      ]);
      expect(await counts(a.tenantId, am)).toEqual(before);
    } finally {
      await setRoundOff(P, false);
    }
  });

  it('F9: ten slots at the highest rate exceed 9,999,999,999 paise: 422 BOOKING_AMOUNT_TOO_LARGE on the quote and on creation', async () => {
    const am = await newAmenity(P, admin, { basis: 'per_slot', standard: '1000000000', chargeHeadId: heads.r1800 });
    const times = Array.from({ length: 10 }, (_, i) => `${String(8 + i).padStart(2, '0')}:00`);
    const day = freshDay();
    const q = await quote(admin, P, bodyFor(am, day, {}, times));
    expect(q.status, JSON.stringify(q.body)).toBe(422);
    expect(q.body.error.code).toBe('BOOKING_AMOUNT_TOO_LARGE');
    expectDocumented('quoteBooking', q, 'too large');
    const made = await book(owner, P, {
      ...bodyFor(am, day, {}, times),
      unitId: fx.units['Q-001'],
      acceptedTermsHash: 'a'.repeat(64),
    });
    expect([made.status, made.body.error.code]).toEqual([422, 'BOOKING_AMOUNT_TOO_LARGE']);
    expectDocumented('createBooking', made, 'too large');
    // Nine slots: the fee fits, the total with 18 per cent tax does not (refused after pricing).
    const taxed = await quote(admin, P, bodyFor(am, freshDay(), {}, times.slice(0, 9)));
    expect([taxed.status, taxed.body.error?.code], JSON.stringify(taxed.body)).toEqual([
      422,
      'BOOKING_AMOUNT_TOO_LARGE',
    ]);
    const five = await quote(admin, P, bodyFor(am, freshDay(), {}, times.slice(0, 5)));
    expect(five.status, JSON.stringify(five.body)).toBe(200);
    expectShape('BookingQuote', five.body, 'five slots');
    expect(five.body.total).toMatch(/^\d{1,10}$/);
  });
});

describe('OQ-213 / F1 / R11 credit scoping over HTTP: Receivables decides what the consumer sees', () => {
  let hall: string;
  beforeAll(async () => {
    hall = await newAmenity(P, admin, {
      basis: 'per_slot',
      standard: '150000',
      deposit: '500000',
      chargeHeadId: heads.r1800,
    });
  });

  it('R11 (F12): the owner and the co-occupant of Q-001 see the same unit credit, equal to the lots', async () => {
    const acct = (await accountOf(h, P, fx.units['Q-001']!))!;
    const sum = await usableSql(acct.id);
    for (const token of [owner, coOccupant]) {
      const q = await quote(token, P, bodyFor(hall, freshDay(), { unitId: fx.units['Q-001'] }));
      expect(q.status, JSON.stringify(q.body)).toBe(200);
      expect(q.body.credit).toEqual({ accountId: acct.id, usable: sum, coversTotal: false });
    }
    expect(sum).toBe(acct.advance);
  });

  it('OQ-213 / M8 (F12): coversTotal is true when the credit equals the total and false one paisa above', async () => {
    const usable = await usableSql((await accountOf(h, P, fx.units['Q-001']!))!.id);
    const exact = await newAmenity(P, admin, { basis: 'per_slot', standard: usable, chargeHeadId: heads.r0 });
    const above = await newAmenity(P, admin, {
      basis: 'per_slot',
      standard: String(BigInt(usable) + 1n),
      chargeHeadId: heads.r0,
    });
    const qe = await quote(owner, P, bodyFor(exact, freshDay(), { unitId: fx.units['Q-001'] }));
    const qa = await quote(owner, P, bodyFor(above, freshDay(), { unitId: fx.units['Q-001'] }));
    expect([qe.body.total, qe.body.credit.coversTotal]).toEqual([usable, true]);
    expect([qa.body.total, qa.body.credit.coversTotal]).toEqual([String(BigInt(usable) + 1n), false]);
  });

  it('BR-BIL-05 / M2b (F12): a reversed lot is not credit', async () => {
    const acct = (await accountOf(h, P, fx.units['Q-001']!))!;
    await cash(P, acct.id, 7_000);
    const lots = await sql<{ id: string; original_minor: string }>(
      h,
      'SELECT id, original_minor::text FROM receivables.advance_credit WHERE account_id = $1 ORDER BY id',
      [acct.id],
    );
    const newest = lots[lots.length - 1]!;
    expect(newest.original_minor).toBe('7000');
    const before = await quote(owner, P, bodyFor(hall, freshDay(), { unitId: fx.units['Q-001'] }));
    await sql(
      h,
      `INSERT INTO receivables.advance_credit_reversal
         (id, tenant_id, property_id, account_id, lot_id, amount_minor, reason, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'synthetic reversal', $7, $7)`,
      [h.ids.next(), a.tenantId, P, acct.id, newest.id, newest.original_minor, a.admin.userId],
    );
    const after = await quote(owner, P, bodyFor(hall, freshDay(), { unitId: fx.units['Q-001'] }));
    expect(BigInt(before.body.credit.usable) - BigInt(after.body.credit.usable)).toBe(7_000n);
    expect(after.body.credit.usable).toBe(await usableSql(acct.id));
  });

  it('BR-ACC-02 (F12): an ex-occupant naming the unit is the 400 on unitId with no denial row; without a unit, credit null', async () => {
    await creditUnit(P, fx.units['Q-003']!, 8_000);
    const live = await quote(leaver, P, bodyFor(hall, freshDay(), { unitId: fx.units['Q-003'] }));
    expect(live.body.credit).toMatchObject({ usable: '8000' });
    const occ = await occupancyOf(P, fx.units['Q-003']!, 'owner');
    const end = await h.post(`/properties/${P}/occupancies/${occ.id}/end`, admin, {
      endDate: todayIst(h),
      version: occ.version,
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    const denials = Number((await denialRows(h, fx.units['Q-003']!))[0]!.n);
    const ex = await quote(leaver, P, bodyFor(hall, freshDay(), { unitId: fx.units['Q-003'] }));
    expect(ex.status).toBe(400);
    expect(ex.body.error.details).toEqual([
      { field: 'unitId', message: 'must name a unit you occupy in this property' },
    ]);
    expect(JSON.stringify(ex.body)).not.toMatch(/usable|credit|8000/);
    expect(Number((await denialRows(h, fx.units['Q-003']!))[0]!.n)).toBe(denials);
    const noUnit = await quote(leaver, P, bodyFor(hall));
    expect(noUnit.status).toBe(200);
    expect(noUnit.body.credit).toBeNull();
  });

  it('OQ-94 / F1 (F12): a suspended member with an active occupancy sees no credit (null), as /me shows them nothing', async () => {
    await creditUnit(P, fx.units['Q-004']!, 3_000);
    const occ = await occupancyOf(P, fx.units['Q-004']!, 'owner');
    const before = await quote(suspended, P, bodyFor(hall, freshDay(), { unitId: fx.units['Q-004'] }));
    expect(before.body.credit).toMatchObject({ usable: '3000' });
    const member = await h.get(`/properties/${P}/members/${occ.member_id}`, admin);
    const sus = await h.post(`/properties/${P}/members/${occ.member_id}/status`, admin, {
      status: 'suspended',
      version: member.body.version,
    });
    expect(sus.status, JSON.stringify(sus.body)).toBe(200);
    const q = await quote(suspended, P, bodyFor(hall, freshDay(), { unitId: fx.units['Q-004'] }));
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.credit).toBeNull();
    expect(JSON.stringify(q.body)).not.toMatch(/"usable"/);
  });

  it('BR-ACC-01 (F12): a resident of another property naming this property’s unit in their own is the 400; on this path the audited 404', async () => {
    const otherAm = await newAmenity(other.id, admin, {
      basis: 'per_slot',
      standard: '1000',
      chargeHeadId: await newHead(other.id, admin),
    });
    const own = await quote(elsewhere, other.id, bodyFor(otherAm, freshDay(), { unitId: fx.units['Q-001'] }));
    expect(own.status).toBe(400);
    const before = Number((await denialRows(h, hall))[0]!.n);
    const here = await quote(elsewhere, P, bodyFor(hall, freshDay(), { unitId: fx.units['Q-001'] }));
    expect(here.status).toBe(404);
    expect(JSON.stringify(here.body)).not.toMatch(/usable|credit/);
    expect(Number((await denialRows(h, hall))[0]!.n)).toBe(before + 1);
  });

  it('F5 (F12): a member moving in after today quotes a slot after the move-in (200); the credit is the balance now, so null', async () => {
    const neighbourMember = (await occupancyOf(P, fx.units['Q-002']!, 'owner')).member_id;
    const occ = await h.post(`/properties/${P}/units/${fx.units['Q-005']}/occupancies`, admin, {
      memberId: neighbourMember,
      type: 'owner',
      startDate: daysAhead(3),
      isPrimary: true,
    });
    expect(occ.status, JSON.stringify(occ.body)).toBe(201);
    const after = await quote(neighbour, P, bodyFor(hall, daysAhead(6), { unitId: fx.units['Q-005'] }));
    expect(after.status, JSON.stringify(after.body)).toBe(200);
    expect(after.body.credit).toBeNull();
    const beforeMoveIn = await quote(neighbour, P, bodyFor(hall, daysAhead(2), { unitId: fx.units['Q-005'] }));
    expect(beforeMoveIn.status).toBe(400);
    expect(beforeMoveIn.body.error.details).toEqual([
      { field: 'unitId', message: 'must name a unit you occupy in this property' },
    ]);
  });

  it('OQ-20 (F12): in a property without units the consumer sees their member account’s credit', async () => {
    const club = a.p2;
    await h.req('post', `/properties/${club}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Fix Club Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    const clubHead = await newHead(club, admin, { taxRateBp: 0, hsnSac: null });
    const clubHall = await newAmenity(club, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: clubHead });
    const member = await consumerFor(club, null, 'Fix Club Member');
    const memberId = (
      await sql<{ id: string }>(
        h,
        `SELECT id FROM residency.member WHERE property_id = $1 AND name = 'Fix Club Member'`,
        [club],
      )
    )[0]!.id;
    const empty = await quote(member, club, bodyFor(clubHall));
    expect(empty.status, JSON.stringify(empty.body)).toBe(200);
    expect(empty.body.credit).toEqual({ accountId: null, usable: '0', coversTotal: false });
    const line = { chargeHeadId: clubHead, description: 'Club levy', amountMinor: 1000 };
    expect((await postInvoice(h, admin, club, { target: { memberId }, lines: [line] })).status).toBe(201);
    const account = (
      await sql<{ id: string }>(h, 'SELECT id FROM receivables.billable_account WHERE member_id = $1', [memberId])
    )[0]!.id;
    await cash(club, account, 201_000);
    const credited = await quote(member, club, bodyFor(clubHall));
    expect(credited.body.credit).toEqual({ accountId: account, usable: '200000', coversTotal: true });
  });
});

describe('R12 / F2 a paid amenity in a property with billing disabled', () => {
  let p: PropertyFixture;
  let head: string;
  let paid: string;
  let free: string;
  let resident: string;
  beforeAll(async () => {
    p = await makeProperty(h, admin, 'S2 Fix Billing Off');
    head = await newHead(p.id, admin);
    paid = await newAmenity(p.id, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: head });
    free = await newAmenity(p.id, admin, { basis: 'free', standard: '0' });
    resident = await consumerFor(p.id, 'Q-001', 'Fix Billing Off');
    const current = await h.get(`/properties/${p.id}`, admin);
    const off = await h.patch(`/properties/${p.id}/modules`, admin, {
      modules: { billing: false },
      version: current.body.version,
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
  });

  it('R12 / F2: the paid quote is 403 MODULE_DISABLED with the billing routes’ code, message and detail; no credit; staff too', async () => {
    const billingRoute = await h.get(`/properties/${p.id}/billing-settings`, admin);
    expect(billingRoute.status).toBe(403);
    for (const token of [resident, admin]) {
      const q = await quote(
        token,
        p.id,
        bodyFor(paid, freshDay(), token === resident ? { unitId: p.units['Q-001'] } : {}),
      );
      expect(q.status, JSON.stringify(q.body)).toBe(403);
      expectDocumented('quoteBooking', q, 'billing off');
      const { requestId: _a, ...error } = q.body.error;
      const { requestId: _b, ...expected } = billingRoute.body.error;
      expect(error).toEqual(expected);
      expect(JSON.stringify(q.body)).not.toMatch(/credit|usable/);
    }
  });

  it('R12 / F2: paid creation is 403 MODULE_DISABLED and writes nothing', async () => {
    const before = await counts(a.tenantId, paid);
    const made = await book(resident, p.id, {
      ...bodyFor(paid),
      unitId: p.units['Q-001'],
      acceptedTermsHash: 'a'.repeat(64),
    });
    expect([made.status, made.body.error.code]).toEqual([403, 'MODULE_DISABLED']);
    expect(made.body.error.details).toEqual([{ module: 'billing' }]);
    expectDocumented('createBooking', made, 'billing off');
    expect(await counts(a.tenantId, paid)).toEqual(before);
  });

  it('R12 / F2: free quotes and bookings are unchanged; staff may still store a paid price rule', async () => {
    const day = freshDay();
    const q = await quote(resident, p.id, bodyFor(free, day, { unitId: p.units['Q-001'] }));
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.credit).toBeNull();
    const made = await book(resident, p.id, {
      ...bodyFor(free, day),
      unitId: p.units['Q-001'],
      acceptedTermsHash: q.body.termsHash,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const stored = await putAmenityWrite(h, `/properties/${p.id}/amenities/${free}/price-rules`, admin, {
      basis: 'per_slot',
      standard: '90000',
      chargeHeadId: head,
    });
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);
  });
});

describe('F4 creation answers its slot decisions before a price refusal (the quote’s order)', () => {
  let doomedHead: string;
  let refused: string;
  let ownerMember: string;
  beforeAll(async () => {
    doomedHead = await newHead(P, admin);
    refused = await newAmenity(P, admin, { basis: 'free', standard: '0' });
    ownerMember = (await occupancyOf(P, fx.units['Q-001']!, 'owner')).member_id;
  });

  it('F4: a slot taken by a booking is 409 BOOKING_SLOT_TAKEN, not 422 BOOKING_CHARGE_NOT_POSTABLE', async () => {
    const day = freshDay();
    const q = await quote(owner, P, bodyFor(refused, day, { unitId: fx.units['Q-001'] }));
    const first = await book(owner, P, {
      ...bodyFor(refused, day),
      unitId: fx.units['Q-001'],
      acceptedTermsHash: q.body.termsHash,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    // The rule turns paid under a head that is then deleted: a price refusal waits for the slot decision.
    await setRule(P, refused, { basis: 'per_slot', standard: '150000', chargeHeadId: doomedHead });
    await sql(h, 'UPDATE receivables.charge_head SET deleted_at = now() WHERE id = $1', [doomedHead]);
    const before = await counts(a.tenantId, refused);
    const again = await book(admin, P, {
      ...bodyFor(refused, day),
      unitId: fx.units['Q-001'],
      memberId: ownerMember,
      acceptedTermsHash: 'a'.repeat(64),
    });
    expect([again.status, again.body.error.code], JSON.stringify(again.body)).toEqual([409, 'BOOKING_SLOT_TAKEN']);
    expectDocumented('createBooking', again, 'taken before refusal');
    expect(await counts(a.tenantId, refused)).toEqual(before);
    // The same selection on a free day is the refusal.
    const open = await book(admin, P, {
      ...bodyFor(refused, freshDay()),
      unitId: fx.units['Q-001'],
      memberId: ownerMember,
      acceptedTermsHash: 'a'.repeat(64),
    });
    expect([open.status, reasonOf(open)]).toEqual([422, 'charge_head_unusable']);
  });

  it('F4: a slot beyond the advance window is 422 OUTSIDE_BOOKING_WINDOW, not the price refusal', async () => {
    const far = await book(admin, P, {
      ...bodyFor(refused, daysAhead(45)),
      unitId: fx.units['Q-001'],
      memberId: ownerMember,
      acceptedTermsHash: 'a'.repeat(64),
    });
    expect([far.status, far.body.error.code], JSON.stringify(far.body)).toEqual([422, 'OUTSIDE_BOOKING_WINDOW']);
  });

  it('F4 / AMN-05: a unit the member does not occupy is 403 NOT_ELIGIBLE, not the price refusal', async () => {
    const res = await book(admin, P, {
      ...bodyFor(refused),
      unitId: fx.units['Q-006'],
      memberId: ownerMember,
      acceptedTermsHash: 'a'.repeat(64),
    });
    expect([res.status, res.body.error.code], JSON.stringify(res.body)).toEqual([403, 'NOT_ELIGIBLE']);
  });
});

describe('BKG-02 terms v2 over HTTP (F3, F8, F12)', () => {
  /** Rebuild the canonical terms v2 from the quote and the amenity detail, as a client could (F3 fields included). */
  interface QuoteBody {
    headCount: number;
    currency: string;
    deposit: string;
    fee: string;
    tax: string;
    roundOff: string;
    total: string;
    rulesText: string | null;
    cancellationPolicy: unknown;
    slots: { startsAt: string; endsAt: string; amount: string }[];
    charge: Record<string, unknown>;
  }
  async function rebuild(q: QuoteBody, amenityId: string) {
    const det = (await h.get(`/properties/${P}/amenities/${amenityId}`, admin)).body;
    const pr = det.pricing;
    const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
    const peak = pr.peak
      ? {
          weekdays: pr.peak.weekdays,
          fromMinute: toMin(pr.peak.from),
          toMinute: toMin(pr.peak.to),
          amountMinor: pr.peak.amount,
        }
      : null;
    return JSON.stringify({
      v: 2,
      amenityId,
      mode: det.amenity.mode,
      headCount: q.headCount,
      currency: q.currency,
      basis: pr.basis,
      standardMinor: pr.standard,
      weekendMinor: pr.weekend ?? null,
      peak,
      depositMinor: q.deposit,
      rulesText: q.rulesText,
      cancellation: q.cancellationPolicy,
      slots: q.slots.map((s) => [s.startsAt, s.endsAt, s.amount]),
      charge: {
        feeMinor: q.fee,
        taxRateBp: q.charge.taxRateBp,
        taxMinor: q.tax,
        roundOffEnabled: q.charge.roundOffEnabled,
        roundOffMinor: q.roundOff,
        depositMinor: q.deposit,
        totalMinor: q.total,
        chargeHeadId: q.charge.chargeHeadId,
        hsnSac: q.charge.hsnSac,
        lineDescription: q.charge.lineDescription,
        collectingEntityId: q.charge.collectingEntityId,
      },
    });
  }
  const ownerBook = (am: string, day: string, hash: string) =>
    book(owner, P, { ...bodyFor(am, day), unitId: fx.units['Q-001'], acceptedTermsHash: hash });

  it('BKG-02 (F12): a client-rebuilt v2 text hashes to termsHash; every tampered charge field is 409; the current hash is 422', async () => {
    const head = await newHead(P, admin);
    const am = await newAmenity(
      P,
      admin,
      {
        basis: 'per_slot',
        standard: '150000',
        deposit: '500000',
        weekend: '170000',
        peak: { weekdays: [5], from: '18:00', to: '22:00', amount: '200000' },
        chargeHeadId: head,
      },
      { rulesText: 'Fix rules' },
    );
    const day = freshDay();
    const q = await quote(owner, P, bodyFor(am, day, { unitId: fx.units['Q-001'] }));
    const v2 = await rebuild(q.body, am);
    expect(sha(v2)).toBe(q.body.termsHash);
    const parsed = JSON.parse(v2) as { charge: Record<string, unknown> };
    for (const field of Object.keys(parsed.charge)) {
      const t = structuredClone(parsed);
      const v = t.charge[field];
      t.charge[field] = typeof v === 'number' ? v + 1 : typeof v === 'boolean' ? !v : `${String(v)}x`;
      const r = await ownerBook(am, day, sha(JSON.stringify(t)));
      expect([r.status, r.body.error.code], field).toEqual([409, 'TERMS_CHANGED']);
    }
    const current = await ownerBook(am, day, q.body.termsHash);
    expect([current.status, current.body.error.code]).toEqual([422, 'PAID_BOOKING_NOT_AVAILABLE']);
    expect((await counts(a.tenantId, am)).holds).toBe('0');
  });

  it('BKG-02 / F3 (F12): every server-side change between quote and creation is 409 TERMS_CHANGED (a renamed head and a round-off setting change too), a deleted head 422; nothing written', async () => {
    const run = async (mutate: (x: { head: string; am: string }) => Promise<void>, standard = '100050') => {
      const head = await newHead(P, admin);
      const am = await newAmenity(P, admin, { basis: 'per_slot', standard, deposit: '500000', chargeHeadId: head });
      const day = freshDay();
      const q = await quote(owner, P, bodyFor(am, day, { unitId: fx.units['Q-001'] }));
      expect(q.status, JSON.stringify(q.body)).toBe(200);
      await mutate({ head, am });
      const before = await counts(a.tenantId, am);
      const r = await ownerBook(am, day, q.body.termsHash);
      expect(await counts(a.tenantId, am)).toEqual(before);
      return [r.status, r.body.error?.code, reasonOf(r) ?? null];
    };
    const conflict = [409, 'TERMS_CHANGED', null];
    expect(
      await run(({ head, am }) =>
        setRule(P, am, { basis: 'per_slot', standard: '100051', deposit: '500000', chargeHeadId: head }),
      ),
    ).toEqual(conflict);
    expect(
      await run(({ head, am }) =>
        setRule(P, am, { basis: 'per_slot', standard: '100050', deposit: '500001', chargeHeadId: head }),
      ),
    ).toEqual(conflict);
    expect(await run(({ head }) => patchHead(P, head, { taxRateBp: 1200 }))).toEqual(conflict);
    expect(
      await run(({ am }) =>
        setRule(P, am, { basis: 'per_slot', standard: '100050', deposit: '500000', chargeHeadId: heads.r1800 }),
      ),
    ).toEqual(conflict);
    expect(await run(({ head }) => patchHead(P, head, { hsnSac: '999653' }))).toEqual(conflict);
    expect(await run(({ head }) => patchHead(P, head, { name: `Renamed ${h.ids.next().slice(-6)}` }))).toEqual(
      conflict,
    );
    try {
      expect(await run(() => setRoundOff(P, true))).toEqual(conflict);
      await setRoundOff(P, false);
      // A whole-rupee total keeps its round-off at 0, but the setting changed: F3 covers it.
      expect(await run(() => setRoundOff(P, true), '100000')).toEqual(conflict);
    } finally {
      await setRoundOff(P, false);
    }
    expect(
      await run(async ({ head }) => {
        await sql(h, 'UPDATE receivables.charge_head SET deleted_at = now() WHERE id = $1', [head]);
      }),
    ).toEqual([422, 'BOOKING_CHARGE_NOT_POSTABLE', 'charge_head_unusable']);
  });

  it('BKG-02 / M1b (F12): a price rule edited after pricing and before the booking transaction is 409 TERMS_CHANGED, nothing written', async () => {
    const am = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: heads.r1800 });
    const day = freshDay();
    const q = await quote(owner, P, bodyFor(am, day, { unitId: fx.units['Q-001'] }));
    const before = await counts(a.tenantId, am);
    // Hold the amenity row: creation prices first (no lock), then waits for the row in its transaction.
    const blocker = await h.db.superPool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM bookings.amenity WHERE id = $1 FOR UPDATE', [am]);
      // supertest sends on then(): start the request now, await it after the edit.
      const pending = ownerBook(am, day, q.body.termsHash).then((r) => r);
      let waiting = 0;
      for (let i = 0; i < 200 && waiting === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        // A row lock is waited on as the holder's transaction: the waiting session shows wait_event_type Lock.
        const [row] = await sql<{ n: string }>(
          h,
          `SELECT count(*)::text AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query ILIKE '%amenity%' AND query ILIKE '%for update%'`,
        );
        waiting = Number(row!.n);
      }
      expect(waiting).toBeGreaterThan(0);
      await blocker.query(
        `UPDATE bookings.amenity_price_rule SET amount_minor = amount_minor + 1 WHERE amenity_id = $1 AND kind = 'standard'`,
        [am],
      );
      await blocker.query('COMMIT');
      const r = await pending;
      expect([r.status, r.body.error.code], JSON.stringify(r.body)).toEqual([409, 'TERMS_CHANGED']);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
    expect(await counts(a.tenantId, am)).toEqual(before);
  });

  it('OQ-40 / F8: the interim PAID_BOOKING_NOT_AVAILABLE states the quote total with its round-off', async () => {
    const am = await newAmenity(P, admin, { basis: 'per_slot', standard: '100050', chargeHeadId: heads.r1800 });
    await setRoundOff(P, true);
    try {
      const day = freshDay();
      const q = await quote(owner, P, bodyFor(am, day, { unitId: fx.units['Q-001'] }));
      expect(q.body).toMatchObject({ fee: '100050', tax: '18009', roundOff: '41', total: '118100' });
      const r = await ownerBook(am, day, q.body.termsHash);
      expect([r.status, r.body.error.code]).toEqual([422, 'PAID_BOOKING_NOT_AVAILABLE']);
      expect(r.body.error.details).toEqual([{ totalMinor: '118100' }]);
    } finally {
      await setRoundOff(P, false);
    }
  });
});

describe('OQ-230 (F12): onDate is the property-local day of the request (IST day boundary)', () => {
  it('OQ-67 / OQ-230: at 18:29 UTC the old entity prices, at 18:31 the new; a hash from 18:29 is 409 at 18:31', async () => {
    const tomorrow = new Date();
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const D = tomorrow.toISOString().slice(0, 10);
    const p = await makeProperty(h, admin, 'S2 Fix Boundary');
    h.clock.setAt(new Date(`${D}T18:00:00Z`));
    try {
      const tok = await freshToken(h, a.admin);
      const am = await newAmenity(p.id, tok, {
        basis: 'per_slot',
        standard: '150000',
        chargeHeadId: await newHead(p.id, tok),
      });
      const cur = await h.get(`/properties/${p.id}/collecting-entities/${p.entityId}`, tok);
      const successor = await h.req('post', `/properties/${p.id}/collecting-entities`, {
        token: tok,
        body: {
          legalName: 'Fix Successor Trust',
          taxRegistration: newGstin(),
          bank: BANK,
          replacesEntityId: p.entityId,
          replacesVersion: cur.body.version,
        },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(successor.status, JSON.stringify(successor.body)).toBe(201);
      const slotDay = new Date(`${D}T00:00:00Z`);
      slotDay.setUTCDate(slotDay.getUTCDate() + 4);
      const sd = slotDay.toISOString().slice(0, 10);
      h.clock.setAt(new Date(`${D}T18:29:00Z`));
      const early = await quote(await freshToken(h, a.admin), p.id, bodyFor(am, sd));
      h.clock.setAt(new Date(`${D}T18:31:00Z`));
      const late = await freshToken(h, a.admin);
      const next = await quote(late, p.id, bodyFor(am, sd));
      expect(early.body.charge.collectingEntityId).toBe(p.entityId);
      expect(next.body.charge.collectingEntityId).toBe(successor.body.id);
      expect(next.body.termsHash).not.toBe(early.body.termsHash);
      const imp = await csvPost(
        h,
        `/properties/${p.id}/members/import`,
        late,
        'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary\r\n' +
          'Fix Boundary Member,+919800069999,,en,,Q-001,owner,2026-01-01,,yes\r\n',
      );
      expect(imp.status).toBe(200);
      const m = await occupancyOf(p.id, p.units['Q-001']!, 'owner');
      const mv = await h.get(`/properties/${p.id}/members/${m.member_id}`, late);
      if (mv.body.status !== 'active')
        expect(
          (
            await h.post(`/properties/${p.id}/members/${m.member_id}/status`, late, {
              status: 'active',
              version: mv.body.version,
            })
          ).status,
        ).toBe(200);
      const body = { ...bodyFor(am, sd), unitId: p.units['Q-001'], memberId: m.member_id };
      const stale = await book(late, p.id, { ...body, acceptedTermsHash: early.body.termsHash });
      expect([stale.status, stale.body.error.code]).toEqual([409, 'TERMS_CHANGED']);
      const current = await book(late, p.id, { ...body, acceptedTermsHash: next.body.termsHash });
      expect(current.body.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
    } finally {
      h.clock.reset();
      admin = await freshToken(h, a.admin);
    }
  });
});

describe('NFR-08 @isolation: another tenant sees nothing of this slice’s answers', () => {
  it('NFR-08: Beta’s consumer and admin quoting Alpha’s hall are the audited 404 with no credit', async () => {
    const hall = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: heads.r1800 });
    const before = Number((await denialRows(h, hall))[0]!.n);
    for (const token of [await freshToken(h, b.admin), await freshToken(h, b.consumer)]) {
      const res = await quote(token, P, bodyFor(hall, freshDay(), { unitId: fx.units['Q-001'] }));
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toMatch(/usable|credit/);
    }
    expect(Number((await denialRows(h, hall))[0]!.n)).toBe(before + 2);
  });
});
