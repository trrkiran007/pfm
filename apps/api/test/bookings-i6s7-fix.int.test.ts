import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { DEVICE } from './support/harness';
import { startLoggedHarness, type LoggedHarness } from './support/logged-harness';
import { BANK, newGstin, newKey, postInvoice, sql, unitBody, LINE } from './support/receivables-s2';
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
 * I6 slice 7 fix pass over HTTP and PostgreSQL (BR-BKG-06, AMN-05, OQ-219, OQ-20, OQ-289, owner ruling R31, NFR-13). With a real
 * pino logger (the logged harness) so that the counter of unavailable standing reads can be seen.
 *
 * - F2 (PROBE-20): while another transaction holds `receivables.billable_account` exclusively, the standing read gives up within
 *   the configured deadline: a consumer is refused 422 standing_unavailable, staff without a reason 422, staff with a reason book
 *   (201, audited as standingUnavailable with the reason's length only), the staff quote shows `reason: unavailable`; each read is
 *   counted (`bookings_defaulter_standing_unavailable_total`, reason timeout) with ids only.
 * - F4: in a property without units the booking account is the member's: a consumer with a member invoice more than N days
 *   overdue is refused at N + 1 and allowed at N; a staff quote naming the member shows the status.
 * - F6 (PROBE-14, PROBE-15): the reason is counted in trimmed code points: 300 between spaces and 300 emoji book; 301 is 400.
 * - F10: an approval amenity is blocked the same way and staff override it into pending approval.
 * - F12 (OQ-289, R31): turning the block on while billing is off is 422 DEFAULTER_BLOCK_NEEDS_BILLING; a block left on while
 *   billing is switched off does not apply (no read, no refusal, no `defaulter`, a staff reason ignored); billing on again
 *   restores it.
 *
 * Every compared day comes from the injected clock (OQ-241, OQ-242). Synthetic data.
 */
let h: LoggedHarness;
let w: World;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 24 * HOUR;
/** AMN-05: the amenities' configured N. */
const N = 10;
const METRIC = 'METRIC bookings_defaulter_standing_unavailable_total';
let a: TenantWorld;
let admin: string;
let P: string;
let club: string;
/** Free, exclusive, block on (N = 10), in P. */
let freeHall: string;
/** Free, staff approval, block on (N = 10), in P. */
let approvalHall: string;
/** Free, block on (N = 10), in the club (no units). */
let clubHall: string;
const units: Record<string, string> = {};
const mobiles: Record<string, string> = {};
/** The member of the club whose member invoice is overdue. */
let clubMemberId: string;
/** The due dates of the overdue invoices (from the invoice responses). */
let due: string;
let clubDue: string;

const ist = (day: string, hhmmss: string) => new Date(`${day}T${hhmmss}+05:30`);
const plusDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const slotAhead = (hours: number) => {
  const t = h.clock.now().getTime() + hours * HOUR + 330 * MINUTE;
  return new Date(Math.ceil(t / HOUR) * HOUR - 330 * MINUTE).toISOString();
};
let slotSerial = 0;
const farSlot = () => slotAhead(48 + 3 * slotSerial++);

const quote = (token: string, body: object, propertyId = P) =>
  h.req('post', `/properties/${propertyId}/bookings/quote`, { token, body });
const book = (token: string, body: object, propertyId = P, key: string = newKey(h)) =>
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
const bookingCount = async () =>
  (await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM bookings.booking`))[0]!.n;
const overrideRows = (bookingId: string) =>
  auditRows(h, `action = 'bookings.booking.defaulter_override' AND entity_id = $1`, [bookingId]);
/** The counter lines logged since `from` (an offset into the log text). */
const metricLines = (from: number) =>
  h
    .logs()
    .slice(from)
    .split('\n')
    .filter((l) => l.includes(METRIC));

async function newAmenity(propertyId: string, extra: Record<string, unknown> = {}) {
  const res = await h.post(`/properties/${propertyId}/amenities`, admin, {
    name: `Hall ${h.ids.next().slice(-6)}`,
    category: 'Hall',
    mode: 'exclusive',
    eligibility: { blockDefaulters: true, defaulterDays: N },
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const ALL_DAY = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '00:00', closes: '24:00' }));
  expect(
    (await putAmenityWrite(h, `/properties/${propertyId}/amenities/${id}/schedule`, admin, { windows: ALL_DAY }))
      .status,
  ).toBe(200);
  return id;
}

let mobileSerial = 0;
/** A resident of the unit (P) or, with `unitCode` null, a member without a unit of `propertyId`. */
async function residentFor(key: string, propertyId: string, unitCode: string | null): Promise<void> {
  const mobile = `+9198000072${String(10 + mobileSerial++).padStart(2, '0')}`;
  mobiles[key] = mobile;
  const name = `Slice Seven Fix Resident ${mobileSerial}`;
  const since = new Date(h.clock.now().getTime() - 200 * DAY).toISOString().slice(0, 10);
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const row =
    unitCode === null
      ? `${name},${mobile},,en,S7F-${mobileSerial},,,,,`
      : `${name},${mobile},,en,,${unitCode},owner,${since},,no`;
  const imported = await csvPost(
    h,
    `/properties/${propertyId}/members/import?invite=true`,
    admin,
    `${header}\r\n${row}\r\n`,
  );
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
}

/** OQ-242: a resident signs in again (mobile OTP) at the current clock and enters the property. */
async function resident(key: string, propertyId = P): Promise<string> {
  const mobile = mobiles[key]!;
  const req = await h.post('/auth/otp/request', null, { mobile });
  expect(req.status, JSON.stringify(req.body)).toBe(200);
  const login = await h.post('/auth/otp/verify', null, {
    challengeId: req.body.challengeId,
    mobile,
    code: lastCode(h, mobile, 'login'),
    device: DEVICE,
  });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  return switchTo(h, login.body.accessToken as string, { tenantId: a.tenantId, propertyId });
}

async function moveTo(at: Date) {
  h.clock.setAt(at);
  admin = await freshToken(h, a.admin);
}

/** A consumer quotes one slot and books it (free amenity), naming the unit when there is one. */
async function consumerBook(token: string, amenityId: string, unitId: string | null, propertyId = P) {
  const body = { amenityId, startsAt: [farSlot()], headCount: 1, ...(unitId ? { unitId } : {}) };
  const q = await quote(token, body, propertyId);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  return { quote: q, res: await book(token, { ...body, acceptedTermsHash: q.body.termsHash }, propertyId) };
}

/** Staff quote and book one free slot for the unit's member. */
async function staffBook(amenityId: string, unitCode: string, extra: object = {}) {
  const body = {
    amenityId,
    startsAt: [farSlot()],
    headCount: 1,
    unitId: units[unitCode],
    memberId: await memberOf(unitCode),
  };
  const q = await quote(admin, body);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  return { quote: q, res: await book(admin, { ...body, acceptedTermsHash: q.body.termsHash, ...extra }) };
}

/** Holds `receivables.billable_account` exclusively in another transaction while `work` runs (PROBE-20). */
async function withAccountsLocked<T>(work: () => Promise<T>): Promise<T> {
  const c = await h.db.superPool.connect();
  try {
    await c.query('BEGIN');
    await c.query('LOCK TABLE receivables.billable_account IN ACCESS EXCLUSIVE MODE');
    return await work();
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

async function setBilling(propertyId: string, on: boolean) {
  const current = await h.get(`/properties/${propertyId}`, admin);
  const res = await h.patch(`/properties/${propertyId}/modules`, admin, {
    modules: { billing: on },
    version: current.body.version,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

beforeAll(async () => {
  h = await startLoggedHarness();
  w = await buildWorld(h);
  a = w.alpha;
  P = a.p1;
  club = a.p2;
  await moveTo(new Date(h.clock.now().getTime() - 60 * DAY));
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower F' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = ['F-1', 'F-2'];
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower F,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  for (const propertyId of [P, club])
    await expectStatus(
      await h.req('post', `/properties/${propertyId}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Slice Seven Fix Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    );
  freeHall = await newAmenity(P);
  approvalHall = await newAmenity(P, { approvalMode: 'staff_approval' });
  clubHall = await newAmenity(club);
  for (const code of codes) await residentFor(code, P, code);
  await residentFor('club-late', club, null);
  await residentFor('club-clear', club, null);
  clubMemberId = (
    await sql<{ id: string }>(
      h,
      `SELECT m.id::text AS id FROM residency.member m WHERE m.property_id = $1 AND m.member_no = $2`,
      [club, 'S7F-3'],
    )
  )[0]!.id;
  await moveTo(new Date(h.clock.now().getTime() + DAY));
  const inv = await postInvoice(h, admin, P, unitBody(units['F-1']!));
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  due = inv.body.dueDate as string;
  // F4: the club has no units; the invoice is the member's (OQ-20: the member account).
  const clubInv = await postInvoice(h, admin, club, { target: { memberId: clubMemberId }, lines: [LINE] });
  expect(clubInv.status, JSON.stringify(clubInv.body)).toBe(201);
  clubDue = clubInv.body.dueDate as string;
}, 1_200_000);

afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

describe('F2 / OQ-219 / NFR-13 PROBE-20: the standing read under a lock gives up in time and is counted', () => {
  it('OQ-219 (PROBE-20): with billable_account locked, a consumer is 422 standing_unavailable within the deadline; nothing written; one counter line, reason timeout, ids only', async () => {
    await moveTo(ist(plusDays(due, 1), '09:00:00'));
    const tok = await resident('F-2');
    const body = { amenityId: freeHall, startsAt: [farSlot()], headCount: 1, unitId: units['F-2'] };
    const q = await quote(tok, body);
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const before = await bookingCount();
    const from = h.logs().length;
    const started = Date.now();
    const { res, waiting } = await withAccountsLocked(async () => {
      const r = await book(tok, { ...body, acceptedTermsHash: q.body.termsHash });
      // Fix F3: by the time the refusal is answered the database has cancelled the read (lock timeout under the deadline):
      // no runtime statement is still waiting on the lock.
      const w = await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM pg_stat_activity WHERE usename = 'ps_app' AND wait_event_type = 'Lock'`,
      );
      return { res: r, waiting: Number(w[0]!.n) };
    });
    expect(waiting).toBe(0);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect([res.status, res.body.error?.code], JSON.stringify(res.body)).toEqual([422, 'BOOKING_DEFAULTER_BLOCKED']);
    expect(res.body.error.details).toEqual([{ field: 'reason', code: 'standing_unavailable' }]);
    expect(await bookingCount()).toBe(before);
    const lines = metricLines(from);
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(line).toMatchObject({
      metric: 'bookings_defaulter_standing_unavailable_total',
      tenantId: a.tenantId,
      propertyId: P,
      amenityId: freeHall,
      operation: 'create',
      reason: 'timeout',
    });
    expect(lines[0]).not.toContain(mobiles['F-2']!);
  });

  it('OQ-219 (PROBE-20): staff without a reason are 422 standing_unavailable; with a reason the booking is made and audited as unavailable with the length only', async () => {
    await moveTo(ist(plusDays(due, 1), '10:00:00'));
    const without = await withAccountsLocked(() => staffBook(freeHall, 'F-2'));
    expect([without.res.status, without.res.body.error?.code]).toEqual([422, 'BOOKING_DEFAULTER_BLOCKED']);
    expect(without.res.body.error.details).toEqual([{ field: 'reason', code: 'standing_unavailable' }]);
    // The staff quote under the lock says why: unavailable, never debt (F7).
    expect(without.quote.body.defaulter).toEqual({ blocked: true, daysOverdue: null, reason: 'unavailable' });
    const from = h.logs().length;
    const withReason = await withAccountsLocked(() =>
      staffBook(freeHall, 'F-2', { defaulterOverrideReason: 'Receivables down, dues checked by hand' }),
    );
    expect(withReason.res.status, JSON.stringify(withReason.res.body)).toBe(201);
    const id = withReason.res.body.id as string;
    expect(await reasonOf(id)).toBe('Receivables down, dues checked by hand');
    const rows = await overrideRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.after).toMatchObject({
      accountId: null,
      daysOverdue: null,
      defaulterDays: N,
      standingUnavailable: true,
      reasonLength: 38,
    });
    expect(JSON.stringify(rows[0])).not.toContain('Receivables down');
    // One quote and one creation were read under the lock.
    expect(metricLines(from).map((l) => (JSON.parse(l) as { operation: string }).operation)).toEqual([
      'quote',
      'create',
    ]);
  });
});

describe('F4 / OQ-20 a property without units: the booking account is the member account', () => {
  it('BR-BKG-06 / OQ-20: a member more than N days overdue is refused at N + 1 and allowed at N; a member with nothing overdue books', async () => {
    await moveTo(ist(plusDays(clubDue, N), '09:00:00'));
    const late = await resident('club-late', club);
    const atN = await consumerBook(late, clubHall, null, club);
    expect(atN.quote.body.defaulter).toEqual({ blocked: false, daysOverdue: N });
    expect(atN.res.status, JSON.stringify(atN.res.body)).toBe(201);
    await moveTo(ist(plusDays(clubDue, N + 1), '09:00:00'));
    const lateAgain = await resident('club-late', club);
    const refused = await consumerBook(lateAgain, clubHall, null, club);
    expect(refused.quote.body.defaulter).toEqual({ blocked: true, daysOverdue: N + 1, reason: 'overdue' });
    expect([refused.res.status, refused.res.body.error?.code]).toEqual([422, 'BOOKING_DEFAULTER_BLOCKED']);
    expect(refused.res.body.error.details).toEqual([{ field: 'reason', code: 'account_overdue', daysOverdue: N + 1 }]);
    const clear = await consumerBook(await resident('club-clear', club), clubHall, null, club);
    expect(clear.res.status, JSON.stringify(clear.res.body)).toBe(201);
  });

  it('BR-BKG-06 / OQ-20 / F5: a staff quote naming the member shows the status; naming no one shows null', async () => {
    await moveTo(ist(plusDays(clubDue, N + 1), '10:00:00'));
    const body = { amenityId: clubHall, startsAt: [farSlot()], headCount: 1 };
    const named = await quote(admin, { ...body, memberId: clubMemberId }, club);
    expect(named.status, JSON.stringify(named.body)).toBe(200);
    expect(named.body.defaulter).toEqual({ blocked: true, daysOverdue: N + 1, reason: 'overdue' });
    const nobody = await quote(admin, body, club);
    expect(nobody.body.defaulter).toBeNull();
  });
});

describe('F5 / F6 / F10 staff quotes, the reason length and an approval amenity', () => {
  it('F5: a staff quote naming a unit the member does not occupy is 400 on unitId; a unit alone names no account (null)', async () => {
    await moveTo(ist(plusDays(due, N + 1), '09:00:00'));
    const body = { amenityId: freeHall, startsAt: [farSlot()], headCount: 1, unitId: units['F-1'] };
    const wrong = await quote(admin, { ...body, memberId: await memberOf('F-2') });
    expect([wrong.status, wrong.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(wrong.body.error.details).toEqual([
      { field: 'unitId', message: 'must name a unit the member occupies in this property' },
    ]);
    const alone = await quote(admin, body);
    expect(alone.status, JSON.stringify(alone.body)).toBe(200);
    expect(alone.body.defaulter).toBeNull();
  });

  it.each([
    ['300 characters between spaces', `  ${'r'.repeat(300)}  `, 300],
    ['300 emoji (600 UTF-16 units)', '\u{1F600}'.repeat(300), 300],
  ])(
    'OQ-219 (PROBE-14 / PROBE-15): %s book over the block; the stored reason is trimmed',
    async (_l, reason, length) => {
      await moveTo(ist(plusDays(due, N + 1), '11:00:00'));
      const { res } = await staffBook(freeHall, 'F-1', { defaulterOverrideReason: reason });
      expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
      const stored = await reasonOf(res.body.id as string);
      expect(stored).toBe(reason.trim());
      expect((await overrideRows(res.body.id as string))[0]!.after).toMatchObject({ reasonLength: length });
    },
  );

  it('OQ-219 (F6): 301 emoji are 400 VALIDATION_FAILED; nothing written', async () => {
    await moveTo(ist(plusDays(due, N + 1), '12:00:00'));
    const before = await bookingCount();
    const { res } = await staffBook(freeHall, 'F-1', { defaulterOverrideReason: '\u{1F600}'.repeat(301) });
    expect([res.status, res.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(await bookingCount()).toBe(before);
  });

  it('BR-BKG-06 (F10): an approval amenity refuses the overdue consumer; staff with a reason book it into pending approval', async () => {
    await moveTo(ist(plusDays(due, N + 1), '13:00:00'));
    const refused = await consumerBook(await resident('F-1'), approvalHall, units['F-1']!);
    expect([refused.res.status, refused.res.body.error?.code]).toEqual([422, 'BOOKING_DEFAULTER_BLOCKED']);
    const { res } = await staffBook(approvalHall, 'F-1', { defaulterOverrideReason: 'Committee allowed it' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.status).toBe('pending_approval');
    expect(await overrideRows(res.body.id as string)).toHaveLength(1);
  });
});

describe('F12 / OQ-289 / R31 the defaulter block needs billing', () => {
  it('OQ-289: with billing off, a block left on does not apply: no read, no refusal, no defaulter, a staff reason ignored; turning a block on is 422; billing on again restores it', async () => {
    await moveTo(ist(plusDays(due, N + 1), '15:00:00'));
    await setBilling(P, false);
    // (a) Creating with the block on, or turning it on, is refused; nothing written.
    const created = await h.post(`/properties/${P}/amenities`, admin, {
      name: `Hall ${h.ids.next().slice(-6)}`,
      category: 'Hall',
      mode: 'exclusive',
      eligibility: { blockDefaulters: true, defaulterDays: N },
    });
    expect([created.status, created.body.error?.code]).toEqual([422, 'DEFAULTER_BLOCK_NEEDS_BILLING']);
    expect(created.body.error.details).toEqual([
      { field: 'eligibility.blockDefaulters', module: 'billing', message: 'needs the billing module' },
    ]);
    const off = await newAmenity(P, { eligibility: { blockDefaulters: false, defaulterDays: N } });
    const current = await h.get(`/properties/${P}/amenities/${off}`, admin);
    const turnOn = await h.patch(`/properties/${P}/amenities/${off}`, admin, {
      eligibility: { ...current.body.amenity.eligibility, blockDefaulters: true },
      version: current.body.amenity.version,
    });
    expect([turnOn.status, turnOn.body.error?.code]).toEqual([422, 'DEFAULTER_BLOCK_NEEDS_BILLING']);
    expect((await h.get(`/properties/${P}/amenities/${off}`, admin)).body.amenity.eligibility.blockDefaulters).toBe(
      false,
    );
    // (b) The block left on does not apply: under the lock nothing is read (no counter line) and the overdue consumer books.
    const from = h.logs().length;
    const tok = await resident('F-1');
    const booked = await withAccountsLocked(() => consumerBook(tok, freeHall, units['F-1']!));
    expect(booked.res.status, JSON.stringify(booked.res.body)).toBe(201);
    expect('defaulter' in booked.quote.body).toBe(false);
    const staff = await withAccountsLocked(() =>
      staffBook(freeHall, 'F-1', { defaulterOverrideReason: 'Not needed while billing is off' }),
    );
    expect(staff.res.status, JSON.stringify(staff.res.body)).toBe(201);
    expect('defaulter' in staff.quote.body).toBe(false);
    expect(await reasonOf(staff.res.body.id as string)).toBeNull();
    expect(await overrideRows(staff.res.body.id as string)).toEqual([]);
    expect(metricLines(from)).toEqual([]);
    // Billing on again: the block applies again.
    await setBilling(P, true);
    const again = await consumerBook(await resident('F-1'), freeHall, units['F-1']!);
    expect(again.quote.body.defaulter).toEqual({ blocked: true, daysOverdue: N + 1, reason: 'overdue' });
    expect([again.res.status, again.res.body.error?.code]).toEqual([422, 'BOOKING_DEFAULTER_BLOCKED']);
  });
});
