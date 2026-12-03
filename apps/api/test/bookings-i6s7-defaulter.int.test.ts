import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { DEVICE, startHarness, type Harness } from './support/harness';
import { BANK, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import {
  acceptInviteRaw,
  auditRows,
  buildWorld,
  freshToken,
  lastCode,
  switchTo,
  type TenantWorld,
  type World,
} from './support/world';

/**
 * I6 slice 7 over HTTP and PostgreSQL (BR-BKG-06, AMN-05, OQ-219, OQ-20, BR-BIL-06, ADR-0005, ADR-0007, ADR-0011 ruling 2,
 * BR-ACC-01, NFR-08). The defaulter block of an amenity (eligibility `blockDefaulters`, `defaulterDays` N) decides at booking
 * creation, on the property-local day of the injected clock, from Receivables' published AccountStanding query: an account whose
 * oldest overdue invoice is more than N days overdue is blocked; exactly N is not.
 *
 * - consumers (free and paid): 422 BOOKING_DEFAULTER_BLOCKED with the days overdue only (no amounts, no invoice numbers) and
 *   nothing written; allowed at N and on an amenity with the block off; a consumer naming an override reason is 403 FORBIDDEN;
 * - staff are refused the same way unless they name `defaulterOverrideReason`; with it the booking is made (every staff payment
 *   option and a free amenity), the reason is stored on the booking and an audit row records actor, account and days; staff
 *   reads show the reason, the member's own read never does; a reason without a block is ignored;
 * - the quote shows `defaulter { blocked, daysOverdue }` while the block is on, for consumers and staff;
 * - isolation (another tenant, staff of another property) with denial-row counts; an idempotent replay answers the first booking.
 *
 * The overdue invoice is posted with the clock moved back; every compared day comes from the injected clock (OQ-241, OQ-242) and
 * every token is signed in again after the clock moves past a token lifetime. `@concurrency` is not needed: the decision is a
 * read made before the transaction and re-decided under the existing amenity lock; it adds no contended write. Synthetic data.
 */
let h: Harness;
let w: World;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 24 * HOUR;
/** AMN-05: the amenities' configured N. */
const N = 10;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
/** Free, exclusive, block on (N = 10). */
let freeHall: string;
/** Per slot 1,500.00 + 18 per cent (1,770.00), block on (N = 10). */
let paidHall: string;
/** Free, block off. */
let openHall: string;
/** Fix F5: free, block on (N = 10), in the sibling property a.p2. */
let clubHall: string;
const units: Record<string, string> = {};
const mobiles: Record<string, string> = {};
/** The due date of the one overdue invoice of unit D-1 (from the invoice response). */
let due: string;

/** OQ-241: the IST instant `hhmmss` on the property day `day` (YYYY-MM-DD). */
const ist = (day: string, hhmmss: string) => new Date(`${day}T${hhmmss}+05:30`);
const plusDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** The start of the first whole property-local (IST) hour at least `hours` from the harness clock. */
const slotAhead = (hours: number) => {
  const t = h.clock.now().getTime() + hours * HOUR + 330 * MINUTE;
  return new Date(Math.ceil(t / HOUR) * HOUR - 330 * MINUTE).toISOString();
};
let slotSerial = 0;
const farSlot = () => slotAhead(48 + 3 * slotSerial++);

const quote = (token: string, body: object, propertyId = P) =>
  h.req('post', `/properties/${propertyId}/bookings/quote`, { token, body });
const book = (token: string, body: object, key: string = newKey(h), propertyId = P) =>
  h.req('post', `/properties/${propertyId}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });
const memberOf = async (unitCode: string) =>
  (
    await sql<{ member_id: string }>(
      h,
      `SELECT member_id::text AS member_id FROM residency.occupancy WHERE unit_id = $1 ORDER BY created_at LIMIT 1`,
      [units[unitCode]],
    )
  )[0]!.member_id;
const reasonOf = async (bookingId: string) =>
  (
    await sql<{ r: string | null }>(h, `SELECT defaulter_override_reason AS r FROM bookings.booking WHERE id = $1`, [
      bookingId,
    ])
  )[0]?.r;
/** Row counts a refused request must leave unchanged (bookings, booking decisions, payments, receipts, charge snapshots). */
const writes = async () =>
  (
    await sql<{ b: string; d: string; p: string; r: string; c: string }>(
      h,
      `SELECT (SELECT count(*) FROM bookings.booking)::text AS b,
              (SELECT count(*) FROM bookings.booking_payment)::text AS d,
              (SELECT count(*) FROM receivables.payment)::text AS p,
              (SELECT count(*) FROM receivables.receipt)::text AS r,
              (SELECT count(*) FROM receivables.booking_charge)::text AS c`,
    )
  )[0]!;
const overrideRows = (bookingId: string) =>
  auditRows(h, `action = 'bookings.booking.defaulter_override' AND entity_id = $1`, [bookingId]);
const denials = async (tenantId: string) =>
  Number(
    (
      await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND tenant_id = $1`,
        [tenantId],
      )
    )[0]!.n,
  );

async function newAmenity(
  price: Record<string, unknown> | null,
  eligibility: { blockDefaulters: boolean; defaulterDays: number },
  propertyId = P,
) {
  const res = await h.post(`/properties/${propertyId}/amenities`, admin, {
    name: `Hall ${h.ids.next().slice(-6)}`,
    category: 'Hall',
    mode: 'exclusive',
    eligibility,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const base = `/properties/${propertyId}/amenities/${id}`;
  const ALL_DAY = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '00:00', closes: '24:00' }));
  expect((await putAmenityWrite(h, `${base}/schedule`, admin, { windows: ALL_DAY })).status).toBe(200);
  if (price) {
    const priced = await putAmenityWrite(h, `${base}/price-rules`, admin, price);
    expect(priced.status, JSON.stringify(priced.body)).toBe(200);
  }
  return id;
}

let mobileSerial = 0;
async function consumerFor(unitCode: string): Promise<void> {
  const mobile = `+9198000071${String(10 + mobileSerial++).padStart(2, '0')}`;
  mobiles[unitCode] = mobile;
  const name = `Slice Seven Resident ${mobileSerial}`;
  // OQ-241: the occupancy starts 200 days before the clock (before the back-dated invoice), never on a fixed real date.
  const since = new Date(h.clock.now().getTime() - 200 * DAY).toISOString().slice(0, 10);
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,${since},,no`].join('\r\n') + '\r\n';
  const imported = await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, csv);
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
}

/** OQ-242: a consumer signs in again (mobile OTP) at the current clock and enters the property. */
async function consumer(unitCode: string): Promise<string> {
  const mobile = mobiles[unitCode]!;
  const req = await h.post('/auth/otp/request', null, { mobile });
  expect(req.status, JSON.stringify(req.body)).toBe(200);
  const login = await h.post('/auth/otp/verify', null, {
    challengeId: req.body.challengeId,
    mobile,
    code: lastCode(h, mobile, 'login'),
    device: DEVICE,
  });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  return switchTo(h, login.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
}

/** OQ-241 / OQ-242: moves the clock to `at` and signs the admin in again there. */
async function moveTo(at: Date) {
  h.clock.setAt(at);
  admin = await freshToken(h, a.admin);
}

/** A consumer quotes one slot for the unit and books it (free: no option; paid: online). */
async function consumerBook(token: string, amenityId: string, unitCode: string, extra: object = {}) {
  const body = { amenityId, startsAt: [farSlot()], headCount: 1, unitId: units[unitCode] };
  const q = await quote(token, body);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const paid = amenityId === paidHall;
  return book(token, {
    ...body,
    acceptedTermsHash: q.body.termsHash,
    ...(paid ? { paymentOption: 'online' } : {}),
    ...extra,
  });
}

/** Staff quote for the unit and book for its member with the option (offline: cash for the quoted total). */
async function staffBook(
  token: string,
  amenityId: string,
  unitCode: string,
  option: 'offline' | 'add_to_invoice' | null,
  extra: object = {},
  key = newKey(h),
) {
  const body = { amenityId, startsAt: [farSlot()], headCount: 1, unitId: units[unitCode] };
  const q = await quote(token, body);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const full = {
    ...body,
    memberId: await memberOf(unitCode),
    acceptedTermsHash: q.body.termsHash,
    ...(option ? { paymentOption: option } : {}),
    ...(option === 'offline'
      ? {
          offline: { mode: 'cash', amount: String(q.body.total), receivedOn: h.clock.now().toISOString().slice(0, 10) },
        }
      : {}),
    ...extra,
  };
  return { res: await book(token, full, key), body: full, key };
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  P = a.p1;
  // The property is set up 60 days before the harness clock, so that its collecting entity is in force when the overdue invoice
  // is posted there (OQ-241: its due date is read from the response).
  await moveTo(new Date(h.clock.now().getTime() - 60 * DAY));
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower D' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = Array.from({ length: 4 }, (_, i) => `D-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower D,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await expectStatus(
    await h.req('post', `/properties/${P}/collecting-entities`, {
      token: admin,
      body: { legalName: 'Slice Seven Trust', taxRegistration: newGstin(), bank: BANK },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  const head = await expectStatus(
    await h.post(`/properties/${P}/charge-heads`, admin, {
      name: `Defaulter hall ${h.ids.next().slice(-8)}`,
      taxRateBp: 1800,
      hsnSac: '999652',
      ledgerCode: 'GL-4400',
      allocationPriority: 970,
    }),
    201,
  );
  const block = { blockDefaulters: true, defaulterDays: N };
  freeHall = await newAmenity(null, block);
  paidHall = await newAmenity({ basis: 'per_slot', standard: '150000', chargeHeadId: head.id }, block);
  openHall = await newAmenity(null, { blockDefaulters: false, defaulterDays: N });
  clubHall = await newAmenity(null, block, a.p2);
  for (const code of codes) await consumerFor(code);
  // The one overdue invoice of D-1 (BR-BIL-06), posted the next day once the entity is in force.
  await moveTo(new Date(h.clock.now().getTime() + DAY));
  const inv = await postInvoice(h, admin, P, unitBody(units['D-1']!));
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  due = inv.body.dueDate as string;
  expect(inv.body.status).toBe('posted');
}, 1_200_000);

afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

describe('BR-BKG-06 / AMN-05 consumers at the boundary of N days on the property day (simulated clock)', () => {
  it('BR-BKG-06: exactly N days overdue at 23:59:30 IST is allowed; 60 seconds later (N + 1 days, after midnight IST) is 422 with the days only, nothing written', async () => {
    await moveTo(ist(plusDays(due, N + 1), '00:00:00'));
    h.clock.advanceMs(-30_000);
    const tok = await consumer('D-1');
    const allowed = await consumerBook(tok, freeHall, 'D-1');
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);
    expect(allowed.body.status).toBe('confirmed');
    h.clock.advanceMs(60_000);
    const before = await writes();
    const refused = await consumerBook(tok, freeHall, 'D-1');
    expect([refused.status, refused.body.error?.code]).toEqual([422, 'BOOKING_DEFAULTER_BLOCKED']);
    expect(refused.body.error.details).toEqual([{ field: 'reason', code: 'account_overdue', daysOverdue: N + 1 }]);
    // ADR-0008: no amounts and no invoice numbers in the refusal.
    expect(JSON.stringify(refused.body)).not.toMatch(/118000|1180\.00|INV\//);
    expect(await writes()).toEqual(before);
  });

  it('BR-BKG-06: a paid amenity (online hold) is refused the same way at N + 1: no hold, no payment', async () => {
    await moveTo(ist(plusDays(due, N + 1), '09:00:00'));
    const tok = await consumer('D-1');
    const before = await writes();
    const res = await consumerBook(tok, paidHall, 'D-1');
    expect([res.status, res.body.error?.code]).toEqual([422, 'BOOKING_DEFAULTER_BLOCKED']);
    expect(res.body.error.details).toEqual([{ field: 'reason', code: 'account_overdue', daysOverdue: N + 1 }]);
    expect(await writes()).toEqual(before);
  });

  it('BR-BKG-06: a paid amenity at exactly N days is held (allowed)', async () => {
    await moveTo(ist(plusDays(due, N), '09:00:00'));
    const tok = await consumer('D-1');
    const res = await consumerBook(tok, paidHall, 'D-1');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.status).toBe('held');
  });

  it('AMN-05: with the block off the same overdue consumer books at N + 1', async () => {
    await moveTo(ist(plusDays(due, N + 1), '10:00:00'));
    const tok = await consumer('D-1');
    const res = await consumerBook(tok, openHall, 'D-1');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('BR-BKG-06: a unit with nothing overdue books on a blocked amenity', async () => {
    await moveTo(ist(plusDays(due, N + 1), '10:30:00'));
    const tok = await consumer('D-2');
    const res = await consumerBook(tok, freeHall, 'D-2');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('OQ-219: a consumer naming an override reason is 403 FORBIDDEN; nothing written, no denial row', async () => {
    await moveTo(ist(plusDays(due, N + 1), '11:00:00'));
    const tok = await consumer('D-1');
    const before = await writes();
    const deniedBefore = await denials(a.tenantId);
    const res = await consumerBook(tok, freeHall, 'D-1', { defaulterOverrideReason: 'Please let me book' });
    expect([res.status, res.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    expect(await writes()).toEqual(before);
    expect(await denials(a.tenantId)).toBe(deniedBefore);
  });
});

describe('BR-BKG-06 / AMN-05 the quote shows the defaulter status while the block is on', () => {
  it('BR-BKG-06: consumer quotes: blocked with the days on a blocked amenity, not blocked for a unit with nothing overdue, absent with the block off', async () => {
    await moveTo(ist(plusDays(due, N + 1), '12:00:00'));
    const late = await consumer('D-1');
    const body = { amenityId: freeHall, startsAt: [farSlot()], headCount: 1, unitId: units['D-1'] };
    const q = await quote(late, body);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.defaulter).toEqual({ blocked: true, daysOverdue: N + 1, reason: 'overdue' });
    const open = await quote(late, { ...body, amenityId: openHall });
    expect('defaulter' in open.body).toBe(false);
    const clear = await quote(await consumer('D-2'), { ...body, unitId: units['D-2'] });
    expect(clear.body.defaulter).toEqual({ blocked: false, daysOverdue: 0 });
  });

  it('BR-BKG-06: a staff quote naming the unit and its member shows the same status; at N it is not blocked', async () => {
    await moveTo(ist(plusDays(due, N), '12:00:00'));
    // Fix F5: staff name the member too, whom residency checks with the unit (a unit alone names no account).
    const body = {
      amenityId: paidHall,
      startsAt: [farSlot()],
      headCount: 1,
      unitId: units['D-1'],
      memberId: await memberOf('D-1'),
    };
    const q = await quote(admin, body);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.defaulter).toEqual({ blocked: false, daysOverdue: N });
    await moveTo(ist(plusDays(due, N + 1), '12:00:00'));
    expect((await quote(admin, { ...body, startsAt: [farSlot()] })).body.defaulter).toEqual({
      blocked: true,
      daysOverdue: N + 1,
      reason: 'overdue',
    });
  });
});

describe('BR-BKG-06 / OQ-219 staff override with a reason', () => {
  it('BR-BKG-06: staff without a reason are refused 422 BOOKING_DEFAULTER_BLOCKED; nothing written', async () => {
    await moveTo(ist(plusDays(due, N + 2), '09:00:00'));
    const before = await writes();
    const { res } = await staffBook(admin, freeHall, 'D-1', null);
    expect([res.status, res.body.error?.code]).toEqual([422, 'BOOKING_DEFAULTER_BLOCKED']);
    expect(res.body.error.details).toEqual([{ field: 'reason', code: 'account_overdue', daysOverdue: N + 2 }]);
    expect(await writes()).toEqual(before);
  });

  it.each([
    ['free', null],
    ['offline', 'offline'],
    ['add to invoice', 'add_to_invoice'],
  ] as const)(
    'OQ-219: staff with a reason book over the block (%s): the reason is stored and an audit row records actor, account and days',
    async (_label, option) => {
      await moveTo(ist(plusDays(due, N + 2), '10:00:00'));
      const amenity = option === null ? freeHall : paidHall;
      const { res } = await staffBook(admin, amenity, 'D-1', option, {
        defaulterOverrideReason: '  Dues settled at the desk today  ',
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const id = res.body.id as string;
      expect(res.body.defaulterOverrideReason).toBe('Dues settled at the desk today');
      expect(await reasonOf(id)).toBe('Dues settled at the desk today');
      const rows = await overrideRows(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actor_user_id: a.admin.userId, entity_type: 'booking', tenant_id: a.tenantId });
      expect(rows[0]!.after).toMatchObject({ daysOverdue: N + 2, defaulterDays: N, standingUnavailable: false });
      expect((rows[0]!.after as { accountId: string }).accountId).toEqual(expect.any(String));
      // Fix F1: the audit row keeps the length of the trimmed reason only, never its words.
      expect((rows[0]!.after as { reasonLength: number }).reasonLength).toBe(30);
      expect('reason' in (rows[0]!.after as object)).toBe(false);
      expect(JSON.stringify(rows[0])).not.toContain('Dues settled');
      // Staff reads show the reason; the member's own read never does.
      const staffRead = await h.get(`/properties/${P}/bookings/${id}`, admin);
      expect(staffRead.body.defaulterOverrideReason).toBe('Dues settled at the desk today');
      const own = await h.get(`/me/bookings/${id}`, await consumer('D-1'), { propertyId: P });
      expect(own.status, JSON.stringify(own.body)).toBe(200);
      expect('defaulterOverrideReason' in own.body).toBe(false);
    },
    300_000,
  );

  it('OQ-219: an empty or a 301-character reason is 400 VALIDATION_FAILED; nothing written', async () => {
    await moveTo(ist(plusDays(due, N + 2), '11:00:00'));
    const before = await writes();
    for (const reason of ['   ', 'r'.repeat(301)]) {
      const { res } = await staffBook(admin, freeHall, 'D-1', null, { defaulterOverrideReason: reason });
      expect([res.status, res.body.error?.code], reason.length.toString()).toEqual([400, 'VALIDATION_FAILED']);
    }
    expect(await writes()).toEqual(before);
  });

  it('OQ-219: a reason without a block is ignored: the booking is made, nothing stored, no override audit row', async () => {
    await moveTo(ist(plusDays(due, N + 2), '12:00:00'));
    const { res } = await staffBook(admin, freeHall, 'D-3', null, { defaulterOverrideReason: 'Not needed' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.id as string;
    expect(await reasonOf(id)).toBeNull();
    expect(await overrideRows(id)).toEqual([]);
    expect('defaulterOverrideReason' in res.body).toBe(false);
  });

  it('ADR-0007: a replay with the same key answers the first booking; one booking, one audit row', async () => {
    await moveTo(ist(plusDays(due, N + 2), '13:00:00'));
    const first = await staffBook(admin, freeHall, 'D-1', null, { defaulterOverrideReason: 'Replay check' });
    expect(first.res.status, JSON.stringify(first.res.body)).toBe(201);
    const before = await writes();
    const again = await book(admin, first.body, first.key);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.res.body);
    expect(await writes()).toEqual(before);
    expect(await overrideRows(first.res.body.id as string)).toHaveLength(1);
  });
});

describe('NFR-08 @isolation the block and its override across tenants and properties', () => {
  it('NFR-08 / BR-ACC-01: another tenant quoting or booking on the property is 404 with a denial row each; nothing written', async () => {
    await moveTo(ist(plusDays(due, N + 2), '14:00:00'));
    const other = await freshToken(h, b.admin);
    const body = {
      amenityId: freeHall,
      startsAt: [farSlot()],
      headCount: 1,
      unitId: units['D-1'],
      memberId: await memberOf('D-1'),
      acceptedTermsHash: 'a'.repeat(64),
      defaulterOverrideReason: 'Cross tenant',
    };
    const before = await writes();
    const deniedBefore = await denials(b.tenantId);
    expect((await quote(other, body)).status).toBe(404);
    expect((await book(other, body)).status).toBe(404);
    expect(await denials(b.tenantId)).toBe(deniedBefore + 2);
    expect(await writes()).toEqual(before);
  });

  it('NFR-08 / BR-ACC-01: staff of another property of the tenant are 404 with a denial row; nothing written', async () => {
    await moveTo(ist(plusDays(due, N + 2), '14:30:00'));
    const pm2 = await freshToken(h, a.pm2);
    const body = {
      amenityId: freeHall,
      startsAt: [farSlot()],
      headCount: 1,
      unitId: units['D-1'],
      memberId: await memberOf('D-1'),
      acceptedTermsHash: 'a'.repeat(64),
      defaulterOverrideReason: 'Other property',
    };
    const before = await writes();
    const deniedBefore = await denials(a.tenantId);
    expect((await quote(pm2, body)).status).toBe(404);
    expect((await book(pm2, body)).status).toBe(404);
    expect(await denials(a.tenantId)).toBe(deniedBefore + 2);
    expect(await writes()).toEqual(before);
  });

  it('NFR-08 / F5: the unit and member of P are unknown in the sibling property: a staff quote on its own amenity naming them is 400, no status', async () => {
    await moveTo(ist(plusDays(due, N + 2), '15:00:00'));
    // Fix F5: an amenity that exists in p2 (block on), so that the refusal comes from residency's check of the member and unit.
    const res = await quote(
      admin,
      {
        amenityId: clubHall,
        startsAt: [farSlot()],
        headCount: 1,
        unitId: units['D-1'],
        memberId: await memberOf('D-1'),
      },
      a.p2,
    );
    expect([res.status, res.body.error?.code], JSON.stringify(res.body)).toEqual([400, 'VALIDATION_FAILED']);
    expect(res.body.error.details).toEqual([{ field: 'memberId', message: 'must name a member of this property' }]);
    expect('defaulter' in res.body).toBe(false);
  });
});
