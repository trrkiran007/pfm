import { randomBytes } from 'node:crypto';
import { BookingScheduledJobs } from '@propsquare/application-bookings';
import { DrizzleBookingRepository, TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BookingStaffPayments } from '@propsquare/application-receivables/public';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { BANK, newGstin, newKey, sql } from './support/receivables-s2';
import { refundConsumers } from './support/refunds';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { expectMoneyIdentities, sagaConsumers } from './support/saga';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 6 fix pass over HTTP and PostgreSQL (BKG-06; owner rulings R26, R27, R28; OQ-281, OQ-283, OQ-264, OQ-125, OQ-262,
 * ADR-0006, ADR-0007, ADM-01, BR-BKG-03, BR-PAY-07, BR-MNY-04, BR-MNY-06):
 *
 * - R28 / OQ-283: any Receivables refusal after the hold (billing switched off, the front-desk cash limit lowered, a collecting
 *   entity replaced, a snapshot the settlement could not post, an add-to-invoice hold that lapsed) cancels the hold at once by
 *   the system (refund 0, `settlement_refused`, previousStatus held), names the booking in the refusal, frees the slot, and a
 *   replay answers the same refusal;
 * - the crash points between Receivables' record and the Bookings decision; concurrent replays all answer 201 with their refs;
 * - the audit rows of a staff booking; the duplicate-reference warning; the approval amenity on both options (R27);
 * - R26 / OQ-281: the add-to-invoice due date is reckoned from the confirmation or approval day (on the invoice day: that
 *   period's due date until its recurring run has started), never the consumer's run day; offline invoices keep the slice 4 rule.
 * Every compared day comes from the injected clock (OQ-241, OQ-242), never the real date. Synthetic data only.
 */
let h: Harness;
let w: World;
const HOUR = 3_600_000;
const MINUTE = 60_000;
let a: TenantWorld;
let admin: string;
let P: string;
/** Exclusive, per slot 1,500.00 + 18 per cent, deposit 5,000.00 (total 6,770.00), auto-confirm, open all day. */
let hall: string;
/** The same charge with tiers 48 h 100%, 24 h 50%, 6 h 25%, 0 h 0%. */
let tierHall: string;
/** The same charge on a staff-approval amenity. */
let approvalHall: string;
const units: Record<string, string> = {};
/** OQ-241 / OQ-242: the property-local (IST) day of the injected clock, `days` from now; never the real date. */
const istDay = (days = 0) =>
  new Date(h.clock.now().getTime() + 330 * MINUTE + days * 24 * HOUR).toISOString().slice(0, 10);
const SWEEP_KEK = randomBytes(32);
const ALL_DAY = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '00:00', closes: '24:00' }));
const TIERS = [
  { hoursBefore: 48, refundPercent: 100 },
  { hoursBefore: 24, refundPercent: 50 },
  { hoursBefore: 6, refundPercent: 25 },
  { hoursBefore: 0, refundPercent: 0 },
];

/** The start of the first whole property-local (IST) hour at least `hours` from the harness clock. */
const slotAhead = (hours: number) => {
  const ist = h.clock.now().getTime() + hours * HOUR + 330 * MINUTE;
  return new Date(Math.ceil(ist / HOUR) * HOUR - 330 * MINUTE).toISOString();
};
let slotSerial = 0;
/** A distinct slot 3 to 8 days ahead, three hours apart (always the 100% tier, inside the 30-day booking window). */
const farSlot = () => slotAhead(72 + 3 * slotSerial++);

const quote = (token: string, body: object, propertyId = P) =>
  h.req('post', `/properties/${propertyId}/bookings/quote`, { token, body });
const book = (token: string, body: object, key: string = newKey(h), propertyId = P) =>
  h.req('post', `/properties/${propertyId}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });
const versionOf = async (bookingId: string) =>
  (await sql<{ version: number }>(h, `SELECT version FROM bookings.booking WHERE id = $1`, [bookingId]))[0]!.version;
const statusOf = async (bookingId: string) =>
  (await sql<{ status: string }>(h, `SELECT status FROM bookings.booking WHERE id = $1`, [bookingId]))[0]?.status;
const memberOf = async (unitCode: string) =>
  (
    await sql<{ member_id: string }>(
      h,
      `SELECT member_id::text AS member_id FROM residency.occupancy WHERE unit_id = $1 ORDER BY created_at LIMIT 1`,
      [units[unitCode]],
    )
  )[0]!.member_id;
const offlineOf = (mode = 'cash', amount = '677000', receivedOn = istDay()) => ({ mode, amount, receivedOn });

/** Staff quote a selection for the unit's member and book it with the option (and offline details). */
async function staffBook(
  token: string,
  amenityId: string,
  unitCode: string,
  startsAt: string,
  option: 'offline' | 'add_to_invoice',
  offline: Record<string, unknown> | null = option === 'offline' ? offlineOf() : null,
  key = newKey(h),
) {
  const body = { amenityId, startsAt: [startsAt], headCount: 1, unitId: units[unitCode] };
  const q = await quote(token, body);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const full = {
    ...body,
    memberId: await memberOf(unitCode),
    acceptedTermsHash: q.body.termsHash,
    paymentOption: option,
    ...(offline ? { offline } : {}),
  };
  return { res: await book(token, full, key), body: full, key };
}

const paymentsOf = (bookingId: string) =>
  sql<{ id: string; channel: string; mode: string; state: string; purpose: string; amount: string }>(
    h,
    `SELECT id::text AS id, channel, mode, state, purpose, amount_minor::text AS amount FROM receivables.payment
      WHERE booking_reference = $1 ORDER BY created_at`,
    [bookingId],
  );
const liveReservations = async (bookingId: string) =>
  Number(
    (
      await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM receivables.advance_reservation r
          WHERE r.booking_id = $1 AND r.kind = 'reserve'
            AND NOT EXISTS (SELECT 1 FROM receivables.advance_reservation y WHERE y.releases_id = r.id)`,
        [bookingId],
      )
    )[0]!.n,
  );
/** BR-BIL-05: the unit account's usable credit (lots less applications, live reservations excluded). */
const usableOf = async (unitCode: string) =>
  BigInt(
    (
      await sql<{ n: string }>(
        h,
        `SELECT (COALESCE((SELECT sum(l.original_minor) FROM receivables.advance_credit l
                             JOIN receivables.billable_account ba ON ba.id = l.account_id
                            WHERE ba.unit_id = $1
                              AND NOT EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id)), 0)
                 - COALESCE((SELECT sum(x.amount_minor) FROM receivables.credit_application x
                              JOIN receivables.billable_account ba ON ba.id = x.account_id WHERE ba.unit_id = $1), 0)
                 - COALESCE((SELECT sum(r.amount_minor) FROM receivables.advance_reservation r
                              JOIN receivables.billable_account ba ON ba.id = r.account_id
                             WHERE ba.unit_id = $1 AND r.kind = 'reserve'
                               AND NOT EXISTS (SELECT 1 FROM receivables.advance_reservation y WHERE y.releases_id = r.id)), 0)
                )::text AS n`,
        [units[unitCode]],
      )
    )[0]!.n,
  );
const balanceOf = async (unitCode: string) =>
  BigInt(
    (
      await sql<{ n: string }>(
        h,
        `SELECT COALESCE((SELECT balance_minor FROM receivables.billable_account WHERE unit_id = $1), 0)::text AS n`,
        [units[unitCode]],
      )
    )[0]!.n,
  );
/** Row counts that a refused request must leave unchanged (bookings, booking decisions, payments, receipts, snapshots). */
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
/** Drains the saga, the refund consumers and the saga again (a release of a reservation follows the cancelled event). */
async function drainAll() {
  const saga = sagaConsumers(h);
  const r = refundConsumers(h);
  await saga.drain();
  await r.deliverRefunds();
  await saga.drain();
  await r.deliverRefunds();
  await r.deliverCredited();
}

let nextPriority = 950;
async function newHead(): Promise<string> {
  const res = await h.post(`/properties/${P}/charge-heads`, admin, {
    name: `Staff booking ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '999652',
    ledgerCode: 'GL-4400',
    allocationPriority: nextPriority++,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function newAmenity(price: Record<string, unknown>, shape: Record<string, unknown> = { mode: 'exclusive' }) {
  const res = await h.post(`/properties/${P}/amenities`, admin, {
    name: `Hall ${h.ids.next().slice(-6)}`,
    category: 'Hall',
    ...shape,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const base = `/properties/${P}/amenities/${id}`;
  expect((await putAmenityWrite(h, `${base}/schedule`, admin, { windows: ALL_DAY })).status).toBe(200);
  const priced = await putAmenityWrite(h, `${base}/price-rules`, admin, price);
  expect(priced.status, JSON.stringify(priced.body)).toBe(200);
  return id;
}

let mobileSerial = 0;
async function consumerFor(unitCode: string): Promise<string> {
  const mobile = `+9198000081${String(10 + mobileSerial++).padStart(2, '0')}`;
  const name = `Slice Six Fix Resident ${mobileSerial}`;
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,2026-01-01,,no`].join('\r\n') + '\r\n';
  const imported = await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, csv);
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower S' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = Array.from({ length: 36 }, (_, i) => `S-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower S,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entityId = (
    await expectStatus(
      await h.req('post', `/properties/${P}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Slice Six Staff Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  expect(entityId).toBeTruthy();
  const head18 = await newHead();
  const price = { basis: 'per_slot', standard: '150000', deposit: '500000', chargeHeadId: head18 };
  hall = await newAmenity(price);
  tierHall = await newAmenity(price);
  const policy = await putAmenityWrite(h, `/properties/${P}/amenities/${tierHall}/cancellation-policy`, admin, {
    tiers: TIERS,
  });
  expect(policy.status, JSON.stringify(policy.body)).toBe(200);
  approvalHall = await newAmenity(price, { mode: 'exclusive', approvalMode: 'staff_approval' });
  for (const code of codes) await consumerFor(code);
}, 1_200_000);

afterAll(async () => {
  await h?.close();
});

// ---------- I6 slice 6 fix pass helpers ----------

const proto = BookingStaffPayments.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
const realRecord = proto.recordOffline!;
const realCharge = proto.chargeToInvoice!;
type StaffInput = { bookingId: string; charge: Record<string, unknown> } & Record<string, unknown>;
type Hook = {
  before?: (input: StaffInput) => Promise<void>;
  after?: (input: StaffInput, out: unknown) => Promise<void>;
  alter?: (input: StaffInput) => StaffInput;
  crash?: boolean;
};
/** Runs `fn` with Receivables' staff command wrapped: a step before or after it, an altered request, or a process stop after it. */
async function hooked<T>(which: 'recordOffline' | 'chargeToInvoice', hook: Hook, fn: () => Promise<T>): Promise<T> {
  const real = which === 'recordOffline' ? realRecord : realCharge;
  let calls = 0;
  proto[which] = async function (this: unknown, input: unknown) {
    calls += 1;
    const i = input as StaffInput;
    if (hook.before) await hook.before(i);
    const out = await real.call(this, hook.alter ? hook.alter(i) : input);
    if (hook.after) await hook.after(i, out);
    if (hook.crash) throw new Error('test: the process stopped after Receivables committed');
    return out;
  };
  try {
    const r = await fn();
    expect(calls, `${which} was reached`).toBeGreaterThan(0);
    return r;
  } finally {
    proto[which] = real;
  }
}

const sweepAlpha = () =>
  withTenantTransaction(h.db.appPool, { tenantId: a.tenantId }, (tx) =>
    new BookingScheduledJobs({
      uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: SWEEP_KEK, ids: h.ids, clock: h.clock }),
      clock: h.clock,
      ids: h.ids,
      batchSize: 500,
    }).sweepStaleHoldBatch(a.tenantId),
  );
const staffCancel = async (id: string) =>
  h.req('post', `/properties/${P}/bookings/${id}/cancel`, {
    token: await freshToken(h, a.admin),
    body: { version: await versionOf(id), reason: 'Synthetic cancel' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const staffReject = async (id: string) =>
  h.req('post', `/properties/${P}/bookings/${id}/reject`, {
    token: await freshToken(h, a.admin),
    body: { version: await versionOf(id), reason: 'Synthetic reject' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const staffApprove = async (id: string) =>
  h.req('post', `/properties/${P}/bookings/${id}/approve`, {
    token: await freshToken(h, a.admin),
    body: { version: await versionOf(id) },
    headers: { 'Idempotency-Key': newKey(h) },
  });
const latestOf = async (unitCode: string) =>
  (
    await sql<{ id: string }>(
      h,
      `SELECT id::text AS id FROM bookings.booking WHERE unit_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [units[unitCode]],
    )
  )[0]!.id;
const decisionsOf = (bookingId: string) =>
  sql<{ source: string; outcome: string; payment_id: string | null }>(
    h,
    `SELECT source, outcome, payment_id::text AS payment_id FROM bookings.booking_payment WHERE booking_id = $1
      ORDER BY created_at`,
    [bookingId],
  );
const invoicesOf = (bookingId: string) =>
  sql<{ id: string; status: string; total: string; paid: string; due: string }>(
    h,
    `SELECT id::text AS id, status, total_minor::text AS total, amount_paid_minor::text AS paid,
            to_char(due_date, 'YYYY-MM-DD') AS due FROM receivables.invoice WHERE booking_reference = $1`,
    [bookingId],
  );
const chargeOf = async (bookingId: string) =>
  (
    await sql<{ settlement: string }>(h, `SELECT settlement FROM receivables.booking_charge WHERE booking_id = $1`, [
      bookingId,
    ])
  )[0]?.settlement;
const refundLotsOf = async (bookingId: string) =>
  Number(
    (
      await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM receivables.advance_credit c JOIN receivables.invoice i ON i.id = c.ref_id
          WHERE c.origin = 'booking_refund' AND i.booking_reference = $1`,
        [bookingId],
      )
    )[0]!.n,
  );
const eventsOf = (bookingId: string) =>
  sql<{ type: string; payload: Record<string, unknown> }>(
    h,
    `SELECT type, payload FROM bookings.outbox_event WHERE aggregate_id = $1 ORDER BY occurred_at, id`,
    [bookingId],
  );
const auditOf = (entityId: string, action: string) =>
  sql<{ actor_kind: string; actor_user_id: string | null; request_id: string | null }>(
    h,
    `SELECT actor_kind, actor_user_id::text AS actor_user_id, request_id FROM audit.audit_log
      WHERE entity_id = $1 AND action = $2 ORDER BY occurred_at`,
    [entityId, action],
  );
/** OQ-283 / R28: the hold Receivables refused is cancelled by the system (refund 0, settlement_refused, previousStatus held). */
async function expectReleased(id: string) {
  expect(await statusOf(id)).toBe('cancelled');
  const cancelled = (await eventsOf(id)).filter((e) => e.type === 'bookings.booking.cancelled.v1');
  expect(cancelled).toHaveLength(1);
  expect(cancelled[0]!.payload).toMatchObject({
    status: 'cancelled',
    cancelInitiator: null,
    refundMinor: '0',
    systemReason: 'settlement_refused',
    previousStatus: 'held',
  });
}
const setBilling = async (on: boolean) => {
  const t = await freshToken(h, a.admin);
  const m = await h.get(`/properties/${P}/modules`, t);
  const r = await h.patch(`/properties/${P}/modules`, t, { version: m.body.version, modules: { billing: on } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const setCashLimit = async (limit: number) => {
  const t = await freshToken(h, a.admin);
  const s = await h.get(`/properties/${P}/payment-settings`, t);
  const r = await h.patch(`/properties/${P}/payment-settings`, t, {
    version: s.body.version,
    frontDeskCashLimitMinor: limit,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const setBillingSettings = async (patch: Record<string, unknown>) => {
  const t = await freshToken(h, a.admin);
  const s = await h.get(`/properties/${P}/billing-settings`, t);
  const r = await h.patch(`/properties/${P}/billing-settings`, t, { ...patch, version: s.body.version });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
/** The IST posting day plus the default due offset (15 days): the slice 4 rule for an offline or online booking invoice. */
const plusDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('OQ-283 / R28 a Receivables refusal after the hold releases the hold at once', () => {
  it('R28: billing switched off after the hold: 403 MODULE_DISABLED naming the booking; the hold is cancelled by the system; the slot is free at once; the replay answers the same refusal', async () => {
    admin = await freshToken(h, a.admin);
    const startsAt = farSlot();
    const key = newKey(h);
    const before = await writes();
    const r = await hooked('recordOffline', { before: async () => setBilling(false) }, () =>
      staffBook(admin, hall, 'S-1', startsAt, 'offline', offlineOf(), key),
    );
    await setBilling(true);
    expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([403, 'MODULE_DISABLED']);
    const id = await latestOf('S-1');
    expect(r.res.body.error.details[0]).toMatchObject({ bookingId: id });
    await expectReleased(id);
    expect(await paymentsOf(id)).toEqual([]);
    expect((await writes()).p).toBe(before.p);
    const other = await staffBook(await freshToken(h, a.admin), hall, 'S-2', startsAt, 'add_to_invoice');
    expect(other.res.status, JSON.stringify(other.res.body)).toBe(201);
    const replay = await book(await freshToken(h, a.admin), r.body, key);
    expect([replay.status, replay.body.error?.code]).toEqual([403, 'MODULE_DISABLED']);
    expect(replay.body.error.details[0]).toMatchObject({ bookingId: id });
    await drainAll();
    expect(await statusOf(id)).toBe('cancelled');
    expect(await decisionsOf(id)).toEqual([]);
    expect(await paymentsOf(id)).toEqual([]);
    await expectMoneyIdentities(h, a.tenantId, 'billing off after the hold');
  });

  it('R28 / BR-PAY-07: the front-desk cash limit lowered after the hold: 422 BOOKING_PAYMENT_NEEDS_APPROVAL naming the booking; nothing posted; the hold is released', async () => {
    const fd = await freshToken(h, a.frontDesk);
    const startsAt = farSlot();
    const before = await writes();
    const r = await hooked('recordOffline', { before: async () => setCashLimit(100) }, () =>
      staffBook(fd, hall, 'S-3', startsAt, 'offline'),
    );
    await setCashLimit(2_000_000);
    expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([
      422,
      'BOOKING_PAYMENT_NEEDS_APPROVAL',
    ]);
    const id = await latestOf('S-3');
    expect(r.res.body.error.details[0]).toMatchObject({ bookingId: id, approvals: ['cash_limit'] });
    await expectReleased(id);
    const after = await writes();
    expect([after.p, after.r]).toEqual([before.p, before.r]);
    const again = await staffBook(await freshToken(h, a.frontDesk), hall, 'S-4', startsAt, 'offline');
    expect([again.res.status, again.res.body.status], JSON.stringify(again.res.body)).toEqual([201, 'confirmed']);
    await drainAll();
    await expectMoneyIdentities(h, a.tenantId, 'cash limit lowered after the hold');
  });

  it.each(['offline', 'add_to_invoice'] as const)(
    'F4 / OQ-264: %s with a snapshot the settlement could not post is 422 BOOKING_CHARGE_NOT_POSTABLE before any money or confirmation; the hold is released',
    async (option) => {
      admin = await freshToken(h, a.admin);
      const unit = option === 'offline' ? 'S-5' : 'S-6';
      const before = await writes();
      const r = await hooked(
        option === 'offline' ? 'recordOffline' : 'chargeToInvoice',
        { alter: (i) => ({ ...i, charge: { ...i.charge, taxMinor: (i.charge.taxMinor as bigint) + 1n } }) },
        () => staffBook(admin, hall, unit, farSlot(), option),
      );
      expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([
        422,
        'BOOKING_CHARGE_NOT_POSTABLE',
      ]);
      const id = await latestOf(unit);
      expect(r.res.body.error.details[0]).toMatchObject({ code: 'amount_not_postable', bookingId: id });
      await expectReleased(id);
      const after = await writes();
      expect([after.p, after.r, after.c]).toEqual([before.p, before.r, before.c]);
      await drainAll();
      expect(await invoicesOf(id)).toEqual([]);
      expect(await balanceOf(unit)).toBe(0n);
    },
  );

  it('OQ-283 / F10: add to invoice whose hold lapses after the charge is kept: 409 HOLD_EXPIRED naming the booking; the hold is released, the charge released, nothing owed; the replay stays 409', async () => {
    admin = await freshToken(h, a.admin);
    const key = newKey(h);
    const r = await hooked(
      'chargeToInvoice',
      {
        after: async () => {
          h.clock.advanceMs(11 * MINUTE);
        },
      },
      () => staffBook(admin, hall, 'S-7', farSlot(), 'add_to_invoice', null, key),
    );
    expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([409, 'HOLD_EXPIRED']);
    const id = await latestOf('S-7');
    expect(r.res.body.error.details[0]).toMatchObject({ bookingId: id });
    await expectReleased(id);
    const replay = await book(await freshToken(h, a.admin), r.body, key);
    expect([replay.status, replay.body.error?.code]).toEqual([409, 'HOLD_EXPIRED']);
    await sweepAlpha();
    await drainAll();
    expect(await invoicesOf(id)).toEqual([]);
    expect(await chargeOf(id)).toBe('released');
    expect(await balanceOf('S-7')).toBe(0n);
    expect(await statusOf(id)).toBe('cancelled');
  });
});

describe('F5 the crash points between recordOffline and the decision (ADR-0006, ADR-0007, BR-BKG-03)', () => {
  it('F5: Receivables committed, then the process stopped: the consumer decides confirmed; the replay answers 201 confirmed with its refs, once', async () => {
    admin = await freshToken(h, a.admin);
    const key = newKey(h);
    const first = await hooked('recordOffline', { crash: true }, () =>
      staffBook(admin, hall, 'S-8', farSlot(), 'offline', offlineOf(), key),
    );
    expect(first.res.status, JSON.stringify(first.res.body)).toBe(500);
    const id = await latestOf('S-8');
    expect(await statusOf(id)).toBe('held');
    expect(await paymentsOf(id)).toHaveLength(1);
    await drainAll();
    expect(await statusOf(id)).toBe('confirmed');
    const replay = await book(await freshToken(h, a.admin), first.body, key);
    expect(replay.status, JSON.stringify(replay.body)).toBe(201);
    const [payment] = await paymentsOf(id);
    expect(replay.body).toMatchObject({ id, status: 'confirmed' });
    expect(replay.body.paymentRefs).toMatchObject({ offlinePaymentId: payment!.id, receiptId: expect.any(String) });
    await drainAll();
    expect(await paymentsOf(id)).toHaveLength(1);
    expect(await decisionsOf(id)).toEqual([expect.objectContaining({ source: 'offline', outcome: 'confirmed' })]);
    expect(await invoicesOf(id)).toEqual([expect.objectContaining({ status: 'paid', paid: '677000' })]);
    expect(await usableOf('S-8')).toBe(0n);
    await expectMoneyIdentities(h, a.tenantId, 'crash then consumer');
  });

  it('F5: Receivables committed, the process stopped and the replay came before any consumer: the replay decides; the later delivery is a no-op', async () => {
    admin = await freshToken(h, a.admin);
    const key = newKey(h);
    const first = await hooked('recordOffline', { crash: true }, () =>
      staffBook(admin, hall, 'S-9', farSlot(), 'offline', offlineOf(), key),
    );
    expect(first.res.status).toBe(500);
    const replay = await book(await freshToken(h, a.admin), first.body, key);
    expect([replay.status, replay.body.status], JSON.stringify(replay.body)).toEqual([201, 'confirmed']);
    const id = replay.body.id as string;
    await drainAll();
    expect(await decisionsOf(id)).toHaveLength(1);
    expect(await invoicesOf(id)).toEqual([expect.objectContaining({ status: 'paid' })]);
    expect(await usableOf('S-9')).toBe(0n);
    await expectMoneyIdentities(h, a.tenantId, 'crash then replay');
  });

  it('F5: payment.succeeded.v1 consumed before the synchronous decision: one decision row (offline source), 201 confirmed', async () => {
    admin = await freshToken(h, a.admin);
    const r = await hooked(
      'recordOffline',
      {
        after: async () => {
          await sagaConsumers(h).drain();
        },
      },
      () => staffBook(admin, hall, 'S-10', farSlot(), 'offline'),
    );
    expect([r.res.status, r.res.body.status], JSON.stringify(r.res.body)).toEqual([201, 'confirmed']);
    const id = r.res.body.id as string;
    expect(await decisionsOf(id)).toEqual([expect.objectContaining({ source: 'offline', outcome: 'confirmed' })]);
    await drainAll();
    expect(await invoicesOf(id)).toHaveLength(1);
    expect(await usableOf('S-10')).toBe(0n);
    await expectMoneyIdentities(h, a.tenantId, 'consumer first');
  });

  it('F5 / F12: staff cancel the held booking before recordOffline (closure marked): 409 INVALID_STATE booking_closed, "cancelled", naming the booking; no payment', async () => {
    admin = await freshToken(h, a.admin);
    const r = await hooked(
      'recordOffline',
      {
        before: async (i) => {
          expect((await staffCancel(i.bookingId)).status).toBe(200);
          await drainAll();
        },
      },
      () => staffBook(admin, hall, 'S-11', farSlot(), 'offline'),
    );
    expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([409, 'INVALID_STATE']);
    const id = await latestOf('S-11');
    expect(r.res.body.error.message).toMatch(/cancelled/);
    expect(r.res.body.error.details[0]).toMatchObject({ reason: 'booking_closed', bookingId: id });
    expect(await paymentsOf(id)).toEqual([]);
    expect(await usableOf('S-11')).toBe(0n);
  });

  it('R6 / OQ-262: staff cancel an add-to-invoice hold before chargeToInvoice (closure marked): 409 INVALID_STATE booking_closed; no charge is kept', async () => {
    admin = await freshToken(h, a.admin);
    const r = await hooked(
      'chargeToInvoice',
      {
        before: async (i) => {
          expect((await staffCancel(i.bookingId)).status).toBe(200);
          await drainAll();
        },
      },
      () => staffBook(admin, hall, 'S-36', farSlot(), 'add_to_invoice'),
    );
    expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([409, 'INVALID_STATE']);
    const id = await latestOf('S-36');
    expect(r.res.body.error.details[0]).toMatchObject({ reason: 'booking_closed', bookingId: id });
    await drainAll();
    expect(await chargeOf(id)).toBeUndefined();
    expect(await invoicesOf(id)).toEqual([]);
  });

  it('F12: staff cancel the held booking after Receivables committed: 409 INVALID_STATE booking_closed naming the payment; the money is credit exactly once', async () => {
    admin = await freshToken(h, a.admin);
    const r = await hooked(
      'recordOffline',
      {
        after: async (i) => {
          expect((await staffCancel(i.bookingId)).status).toBe(200);
          await drainAll();
        },
      },
      () => staffBook(admin, hall, 'S-12', farSlot(), 'offline'),
    );
    expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([409, 'INVALID_STATE']);
    const id = await latestOf('S-12');
    const [payment] = await paymentsOf(id);
    expect(r.res.body.error.message).toMatch(/cancelled/);
    expect(r.res.body.error.details[0]).toMatchObject({
      reason: 'booking_closed',
      paymentId: payment!.id,
      bookingId: id,
    });
    await drainAll();
    expect(await statusOf(id)).toBe('cancelled');
    expect(await invoicesOf(id)).toEqual([]);
    expect(await liveReservations(id)).toBe(0);
    expect(await refundLotsOf(id)).toBe(0);
    expect(await usableOf('S-12')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'cancelled after the record');
  });

  it('F5: the hold lapses and another staff booking takes the slot before the decision: 409 HOLD_EXPIRED slot_taken naming the payment; unplaced; the money is credit once', async () => {
    admin = await freshToken(h, a.admin);
    const startsAt = farSlot();
    let other = 0;
    const r = await hooked(
      'recordOffline',
      {
        before: async () => {
          h.clock.advanceMs(11 * MINUTE);
          other = (await staffBook(await freshToken(h, a.admin), hall, 'S-14', startsAt, 'add_to_invoice')).res.status;
        },
      },
      () => staffBook(admin, hall, 'S-13', startsAt, 'offline'),
    );
    expect(other).toBe(201);
    expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([409, 'HOLD_EXPIRED']);
    const id = await latestOf('S-13');
    const [payment] = await paymentsOf(id);
    expect(r.res.body.error.details[0]).toMatchObject({ paymentId: payment!.id, bookingId: id });
    expect(await decisionsOf(id)).toEqual([expect.objectContaining({ source: 'offline', outcome: 'unplaced' })]);
    await drainAll();
    expect(await statusOf(id)).toBe('expired');
    expect(await usableOf('S-13')).toBe(677_000n);
    expect(await liveReservations(id)).toBe(0);
    expect(await invoicesOf(id)).toEqual([]);
    await expectMoneyIdentities(h, a.tenantId, 'slot taken after the lapse');
  });

  it('F5 / BR-BKG-03: the hold lapses (swept) with the slot still free and no closure yet: the late offline payment confirms the booking', async () => {
    admin = await freshToken(h, a.admin);
    const r = await hooked(
      'recordOffline',
      {
        before: async () => {
          h.clock.advanceMs(11 * MINUTE);
          await sweepAlpha();
        },
      },
      () => staffBook(admin, hall, 'S-15', farSlot(), 'offline'),
    );
    expect([r.res.status, r.res.body.status], JSON.stringify(r.res.body)).toEqual([201, 'confirmed']);
    const id = r.res.body.id as string;
    await drainAll();
    expect(await statusOf(id)).toBe('confirmed');
    expect(await invoicesOf(id)).toEqual([expect.objectContaining({ status: 'paid', paid: '677000' })]);
    expect(await usableOf('S-15')).toBe(0n);
    expect(await liveReservations(id)).toBe(0);
    await expectMoneyIdentities(h, a.tenantId, 'confirmed late');
  });

  it('F5: the hold lapsed, was swept and its expiry consumed before recordOffline: 409 HOLD_EXPIRED; nothing recorded; the booking stays expired', async () => {
    admin = await freshToken(h, a.admin);
    const r = await hooked(
      'recordOffline',
      {
        before: async () => {
          h.clock.advanceMs(11 * MINUTE);
          await sweepAlpha();
          await drainAll();
        },
      },
      () => staffBook(admin, hall, 'S-16', farSlot(), 'offline'),
    );
    expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([409, 'HOLD_EXPIRED']);
    const id = await latestOf('S-16');
    expect(await paymentsOf(id)).toEqual([]);
    expect(await statusOf(id)).toBe('expired');
  });
});

describe('F6 replays (ADR-0007)', () => {
  it.each(['offline', 'add_to_invoice'] as const)(
    'F6: four concurrent replays of a %s key after a crash all answer 201 with the one booking; one payment at most, one decision, one invoice',
    async (option) => {
      admin = await freshToken(h, a.admin);
      const key = newKey(h);
      const unit = option === 'offline' ? 'S-17' : 'S-18';
      const first = await hooked(option === 'offline' ? 'recordOffline' : 'chargeToInvoice', { crash: true }, () =>
        staffBook(admin, hall, unit, farSlot(), option, option === 'offline' ? offlineOf() : null, key),
      );
      expect(first.res.status).toBe(500);
      const rs = await Promise.all([1, 2, 3, 4].map(() => book(admin, first.body, key)));
      expect(
        rs.map((x) => x.status),
        JSON.stringify(rs.map((x) => x.body)),
      ).toEqual([201, 201, 201, 201]);
      const id = rs[0]!.body.id as string;
      for (const x of rs) expect(x.body).toMatchObject({ id, status: 'confirmed', paymentRefs: expect.any(Object) });
      await drainAll();
      expect(await paymentsOf(id)).toHaveLength(option === 'offline' ? 1 : 0);
      expect(await decisionsOf(id)).toHaveLength(1);
      expect(await invoicesOf(id)).toHaveLength(1);
      expect(await balanceOf(unit)).toBe(option === 'offline' ? 0n : 677_000n);
      await expectMoneyIdentities(h, a.tenantId, `concurrent replays ${option}`);
    },
  );

  it('F6: the replay of a settled staff booking answers the first 201 body with its paymentRefs', async () => {
    admin = await freshToken(h, a.admin);
    const { res, body, key } = await staffBook(admin, hall, 'S-19', farSlot(), 'offline');
    expect(res.status).toBe(201);
    const replay = await book(admin, body, key);
    expect(replay.status).toBe(201);
    expect(replay.body.paymentRefs).toEqual(res.body.paymentRefs);
    expect(replay.body.paymentRefs.offlinePaymentId).toBe((await paymentsOf(res.body.id as string))[0]!.id);
    await drainAll();
  });

  it('F6: a consumer online booking replay answers the paymentRefs the first answer had', async () => {
    const tok = await consumerFor('S-20');
    const body = { amenityId: hall, startsAt: [farSlot()], headCount: 1, unitId: units['S-20'] };
    const q = await quote(tok, body);
    const key = newKey(h);
    const full = { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' };
    const first = await book(tok, full, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await book(tok, full, key);
    expect(again.status).toBe(201);
    expect(again.body.paymentRefs).toEqual(first.body.paymentRefs);
  });
});

describe('OQ-346 a replay whose read races the decision of another replay (ADR-0007, BKG-06)', () => {
  const bookingProto = DrizzleBookingRepository.prototype as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  const realGet = bookingProto.get!;

  /**
   * Runs `fn` with the first plain (not FOR UPDATE) read of `bookingId` paused after its query: `step` runs to completion before
   * the read returns, so whatever `step` commits lands between that read and the reader's next statement (READ COMMITTED).
   */
  async function afterFirstRead<T>(bookingId: string, step: () => Promise<unknown>, fn: () => Promise<T>): Promise<T> {
    let fired = false;
    bookingProto.get = async function (this: unknown, id: unknown, opts?: unknown) {
      const out = await realGet.call(this, id, opts);
      const forUpdate = (opts as { forUpdate?: boolean } | undefined)?.forUpdate === true;
      if (!fired && id === bookingId && !forUpdate) {
        fired = true;
        await step();
      }
      return out;
    };
    try {
      const r = await fn();
      expect(fired, 'the paused read was reached').toBe(true);
      return r;
    } finally {
      bookingProto.get = realGet;
    }
  }

  it.each([
    ['offline', 'S-17'],
    ['add_to_invoice', 'S-18'],
  ] as const)(
    'OQ-346 / BKG-06: a %s replay that read the hold just before another replay decided it answers 201 confirmed (never held), stores the final answer, and nothing is taken twice',
    async (option, unit) => {
      admin = await freshToken(h, a.admin);
      const key = newKey(h);
      const first = await hooked(option === 'offline' ? 'recordOffline' : 'chargeToInvoice', { crash: true }, () =>
        staffBook(admin, hall, unit, farSlot(), option, option === 'offline' ? offlineOf() : null, key),
      );
      expect(first.res.status).toBe(500);
      const id = await latestOf(unit);
      expect(await statusOf(id)).toBe('held');
      let other: Awaited<ReturnType<typeof book>> | null = null;
      const late = await afterFirstRead(
        id,
        async () => {
          other = await book(admin, first.body, key);
        },
        () => book(admin, first.body, key),
      );
      const settled = other as Awaited<ReturnType<typeof book>> | null;
      expect([settled?.status, settled?.body.status], JSON.stringify(settled?.body)).toEqual([201, 'confirmed']);
      expect([late.status, late.body.status], JSON.stringify(late.body)).toEqual([201, 'confirmed']);
      expect(late.body).toMatchObject({ id, paymentRefs: expect.any(Object) });
      // ADR-0007: the key keeps the final answer, so a later replay answers it too.
      const stored = await sql<{ status: string | null }>(
        h,
        `SELECT response->>'status' AS status FROM bookings.idempotency_key WHERE split_part(key, ':', 2) = $1`,
        [key],
      );
      expect(stored).toEqual([{ status: 'confirmed' }]);
      const again = await book(admin, first.body, key);
      expect([again.status, again.body.status]).toEqual([201, 'confirmed']);
      await drainAll();
      expect(await statusOf(id)).toBe('confirmed');
      expect(await paymentsOf(id)).toHaveLength(option === 'offline' ? 1 : 0);
      expect(await decisionsOf(id)).toHaveLength(1);
      expect(await invoicesOf(id)).toHaveLength(1);
      await expectMoneyIdentities(h, a.tenantId, `replay racing the decision ${option}`);
    },
  );
});

describe('F7 / R9 / R13 the audit rows of a staff booking (ADM-01)', () => {
  it('F7: the confirmation audit names the staff actor and the request; Receivables audits the payment record', async () => {
    admin = await freshToken(h, a.admin);
    const { res } = await staffBook(admin, hall, 'S-21', farSlot(), 'offline');
    expect(res.status).toBe(201);
    const id = res.body.id as string;
    const [created] = await auditOf(id, 'bookings.booking.created');
    expect(created?.request_id).toBeTruthy();
    expect(await auditOf(id, 'bookings.booking.confirmed')).toEqual([
      { actor_kind: 'user', actor_user_id: a.admin.userId, request_id: created!.request_id },
    ]);
    const [payment] = await paymentsOf(id);
    expect(await auditOf(payment!.id, 'receivables.payment.recorded')).toEqual([
      { actor_kind: 'user', actor_user_id: a.admin.userId, request_id: created!.request_id },
    ]);
    await drainAll();
  });

  it('R13: Receivables audits the charge kept for an add-to-invoice booking', async () => {
    admin = await freshToken(h, a.admin);
    const { res } = await staffBook(admin, hall, 'S-22', farSlot(), 'add_to_invoice');
    expect(res.status).toBe(201);
    const id = res.body.id as string;
    const [created] = await auditOf(id, 'bookings.booking.created');
    const kept = await sql<{ actor_kind: string; actor_user_id: string | null; request_id: string | null }>(
      h,
      `SELECT actor_kind, actor_user_id::text AS actor_user_id, request_id FROM audit.audit_log
        WHERE action = 'receivables.booking_charge.to_invoice' AND after->>'bookingId' = $1`,
      [id],
    );
    expect(kept).toEqual([{ actor_kind: 'user', actor_user_id: a.admin.userId, request_id: created!.request_id }]);
    await drainAll();
  });
});

describe('F11 / OQ-125 the duplicate-reference warning', () => {
  it('OQ-125: a second staff UPI booking payment with the same reference answers duplicateReference with the first payment id', async () => {
    admin = await freshToken(h, a.admin);
    const reference = `UPI-SYNTH-${h.ids.next().slice(-10)}`;
    const details = { ...offlineOf('upi'), reference };
    const first = await staffBook(admin, hall, 'S-23', farSlot(), 'offline', details);
    expect(first.res.status, JSON.stringify(first.res.body)).toBe(201);
    expect(first.res.body.duplicateReference).toBeUndefined();
    const second = await staffBook(admin, hall, 'S-24', farSlot(), 'offline', details);
    expect(second.res.status, JSON.stringify(second.res.body)).toBe(201);
    const [firstPayment] = await paymentsOf(first.res.body.id as string);
    expect(second.res.body.duplicateReference).toEqual({ paymentIds: [firstPayment!.id] });
    await drainAll();
    await expectMoneyIdentities(h, a.tenantId, 'duplicate reference');
  });
});

describe('F3 / R27 the approval amenity', () => {
  it.each(['reject', 'cancel'] as const)(
    'R27: offline pending approval, then %s: the reserved money is released as credit exactly once; no invoice; the charge is released',
    async (how) => {
      admin = await freshToken(h, a.admin);
      const unit = how === 'reject' ? 'S-25' : 'S-26';
      const { res } = await staffBook(admin, approvalHall, unit, farSlot(), 'offline');
      expect([res.status, res.body.status]).toEqual([201, 'pending_approval']);
      const id = res.body.id as string;
      await drainAll();
      expect(await liveReservations(id)).toBe(1);
      const r = how === 'reject' ? await staffReject(id) : await staffCancel(id);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      await drainAll();
      await drainAll();
      expect(await usableOf(unit)).toBe(677_000n);
      expect(await liveReservations(id)).toBe(0);
      expect(await refundLotsOf(id)).toBe(0);
      expect(await invoicesOf(id)).toEqual([]);
      expect(await chargeOf(id)).toBe('released');
      await expectMoneyIdentities(h, a.tenantId, `offline pending ${how}`);
    },
  );

  it.each(['reject', 'cancel'] as const)(
    'R27: add to invoice pending approval, then %s: refund 0; no invoice; nothing owed; the charge is released',
    async (how) => {
      admin = await freshToken(h, a.admin);
      const unit = how === 'reject' ? 'S-27' : 'S-28';
      const { res } = await staffBook(admin, approvalHall, unit, farSlot(), 'add_to_invoice');
      expect([res.status, res.body.status]).toEqual([201, 'pending_approval']);
      const id = res.body.id as string;
      await drainAll();
      expect(await invoicesOf(id)).toEqual([]);
      const r = how === 'reject' ? await staffReject(id) : await staffCancel(id);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.refund).toBe('0');
      await drainAll();
      expect(await invoicesOf(id)).toEqual([]);
      expect(await balanceOf(unit)).toBe(0n);
      expect(await chargeOf(id)).toBe('released');
    },
  );
});

describe('R8 the booking lock of the offline record (OQ-262)', () => {
  it('R8: recordOffline waits for the per-booking lock another transaction holds before it writes the payment', async () => {
    admin = await freshToken(h, a.admin);
    let seenWhileLocked = -1;
    let held: Promise<void> = Promise.resolve();
    const r = await hooked(
      'recordOffline',
      {
        before: async (i) => {
          const client = await h.db.superPool.connect();
          await client.query('BEGIN');
          await client.query(
            `SELECT pg_advisory_xact_lock(hashtextextended('receivables.booking:' || $1 || ':' || $2, 0))`,
            [a.tenantId, i.bookingId],
          );
          held = (async () => {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            const n = await h.db.superPool.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM receivables.payment WHERE booking_reference = $1`,
              [i.bookingId],
            );
            seenWhileLocked = Number(n.rows[0]!.n);
            await client.query('COMMIT');
            client.release();
          })();
        },
      },
      () => staffBook(admin, hall, 'S-29', farSlot(), 'offline'),
    );
    await held;
    expect(seenWhileLocked).toBe(0);
    expect([r.res.status, r.res.body.status], JSON.stringify(r.res.body)).toEqual([201, 'confirmed']);
    expect(await paymentsOf(r.res.body.id as string)).toHaveLength(1);
    await drainAll();
  });
});

// The tests below move the injected clock; each block restores it.

describe('R26 / OQ-281 the add-to-invoice due date is reckoned from the decision day (BR-MNY-06)', () => {
  afterAll(async () => {
    await setBillingSettings({ cycle: 'monthly', invoiceDay: 1, dueOffsetDays: 15 });
    h.clock.reset();
    admin = await freshToken(h, a.admin);
  });

  const atAndBook = async (at: string, unit: string) => {
    h.clock.setAt(new Date(at));
    const { res } = await staffBook(await freshToken(h, a.admin), hall, unit, slotAhead(72), 'add_to_invoice');
    expect([res.status, res.body.status], JSON.stringify(res.body)).toEqual([201, 'confirmed']);
    return res.body.id as string;
  };
  /** The consumer runs a day after the decision, so its own run day would give another answer. */
  const dueAfterADay = async (id: string) => {
    h.clock.advanceMs(24 * HOUR);
    await drainAll();
    return (await invoicesOf(id))[0]?.due;
  };

  it.each([
    ['the day before the invoice day (31 Jan IST)', '2027-01-31T12:00:00Z', '2027-02-16'],
    ['the invoice day with no recurring run of the period (1 Feb 00:30 IST)', '2027-01-31T19:00:00Z', '2027-02-16'],
    ['the day after the invoice day (2 Feb IST)', '2027-02-02T06:00:00Z', '2027-03-16'],
  ])('R26: monthly, invoice day 1, 15 days: %s', async (_l, at, due) => {
    await setBillingSettings({ cycle: 'monthly', invoiceDay: 1, dueOffsetDays: 15 });
    const id = await atAndBook(at, 'S-30');
    expect(await dueAfterADay(id)).toBe(due);
  });

  it('R26: the invoice day once the recurring run of the period has started: the next period (1 Mar run started, due 16 Apr)', async () => {
    await setBillingSettings({ cycle: 'monthly', invoiceDay: 1, dueOffsetDays: 15 });
    h.clock.setAt(new Date('2027-02-28T19:00:00Z')); // 1 Mar 00:30 IST
    const run = await h.req('post', `/properties/${P}/invoice-runs`, {
      token: await freshToken(h, a.admin),
      body: { kind: 'recurring', period: '2027-03-01' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const id = await atAndBook('2027-02-28T19:30:00Z', 'S-30');
    expect(await dueAfterADay(id)).toBe('2027-04-16');
  });

  it.each([
    ['the day before (27 Feb)', '2027-02-27T06:00:00Z', '2027-03-05'],
    ['the invoice day 28 Feb with no run', '2027-02-28T06:00:00Z', '2027-03-05'],
  ])('R26: month end, invoice day 28, 5 days: %s', async (_l, at, due) => {
    await setBillingSettings({ cycle: 'monthly', invoiceDay: 28, dueOffsetDays: 5 });
    const id = await atAndBook(at, 'S-30');
    expect(await dueAfterADay(id)).toBe(due);
  });

  it('R26: a quarterly cycle (financial year from April): 10 May is due with the July invoice', async () => {
    await setBillingSettings({ cycle: 'quarterly', invoiceDay: 1, dueOffsetDays: 15 });
    const id = await atAndBook('2027-05-10T06:00:00Z', 'S-30');
    expect(await dueAfterADay(id)).toBe('2027-07-16');
  });

  it('R26 / R27: an add-to-invoice booking approved later is due from the approval day, not the booking day nor the consumer day', async () => {
    await setBillingSettings({ cycle: 'monthly', invoiceDay: 1, dueOffsetDays: 15 });
    h.clock.setAt(new Date('2027-08-30T06:00:00Z'));
    const { res } = await staffBook(
      await freshToken(h, a.admin),
      approvalHall,
      'S-31',
      slotAhead(7 * 24),
      'add_to_invoice',
    );
    expect([res.status, res.body.status]).toEqual([201, 'pending_approval']);
    const id = res.body.id as string;
    await drainAll();
    expect(await invoicesOf(id)).toEqual([]);
    h.clock.setAt(new Date('2027-09-02T06:00:00Z'));
    expect((await staffApprove(id)).status).toBe(200);
    h.clock.setAt(new Date('2027-10-03T06:00:00Z'));
    await drainAll();
    expect(await invoicesOf(id)).toEqual([expect.objectContaining({ status: 'posted', paid: '0', due: '2027-10-16' })]);
    expect(await balanceOf('S-31')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'approved add to invoice');
  });

  it('P2 / slice 4 rule: an offline booking invoice is due the posting day plus the property offset (never the recurring rule)', async () => {
    await setBillingSettings({ cycle: 'monthly', invoiceDay: 1, dueOffsetDays: 15 });
    h.clock.setAt(new Date('2027-11-10T06:00:00Z'));
    const { res } = await staffBook(await freshToken(h, a.admin), hall, 'S-32', slotAhead(72), 'offline');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    await drainAll();
    expect(await invoicesOf(res.body.id as string)).toEqual([
      expect.objectContaining({ status: 'paid', due: plusDays(istDay(), 15) }),
    ]);
  });
  it('R15 / BR-MNY-06: just after midnight IST (the UTC day is the day before) a payment received today records under the posting gate on the property day', async () => {
    h.clock.setAt(new Date('2027-11-25T19:00:00Z')); // 26 Nov 00:30 IST
    const { res } = await staffBook(
      await freshToken(h, a.admin),
      hall,
      'S-32',
      slotAhead(72),
      'offline',
      offlineOf('cash', '677000', '2027-11-26'),
    );
    expect([res.status, res.body.status], JSON.stringify(res.body)).toEqual([201, 'confirmed']);
    const [payment] = await paymentsOf(res.body.id as string);
    expect(payment).toMatchObject({ state: 'success' });
    await drainAll();
  });
});

describe('R28 a collecting entity other than the snapshot one at the record', () => {
  /*
   * A successor entity cannot come into force on this property while it has open balances (ENTITY_CHANGE_BLOCKED, OQ-73), so
   * the record is handed a snapshot naming another entity than the one in force: the check Receivables runs under the posting
   * gate is the same (ADR-0015 addendum E).
   */
  it.each(['offline', 'add_to_invoice'] as const)(
    'R28: %s whose snapshot entity is no longer in force: 409 COLLECTING_ENTITY_CHANGED naming the booking; the hold is released; the slot books at once',
    async (option) => {
      admin = await freshToken(h, a.admin);
      const startsAt = farSlot();
      const unit = option === 'offline' ? 'S-33' : 'S-34';
      const before = await writes();
      const r = await hooked(
        option === 'offline' ? 'recordOffline' : 'chargeToInvoice',
        { alter: (i) => ({ ...i, charge: { ...i.charge, collectingEntityId: h.ids.next() } }) },
        () => staffBook(admin, hall, unit, startsAt, option),
      );
      expect([r.res.status, r.res.body.error?.code], JSON.stringify(r.res.body)).toEqual([
        409,
        'COLLECTING_ENTITY_CHANGED',
      ]);
      const id = await latestOf(unit);
      expect(r.res.body.error.details[0]).toMatchObject({ bookingId: id });
      await expectReleased(id);
      const after = await writes();
      expect([after.p, after.c]).toEqual([before.p, before.c]);
      const again = await staffBook(await freshToken(h, a.admin), hall, 'S-35', startsAt, 'add_to_invoice');
      expect([again.res.status, again.res.body.status], JSON.stringify(again.res.body)).toEqual([201, 'confirmed']);
      await drainAll();
      await expectMoneyIdentities(h, a.tenantId, `entity changed ${option}`);
    },
  );
});
