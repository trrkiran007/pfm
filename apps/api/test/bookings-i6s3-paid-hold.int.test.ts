import { randomBytes } from 'node:crypto';
import { BookingScheduledJobs } from '@propsquare/application-bookings';
import { TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, makeProperty, newGstin, newKey, sql } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 3 over HTTP and PostgreSQL (BKG-04, PAY-01 reuse, BR-BKG-01, BR-BKG-02, BR-BKG-08, BR-ACC-01, OQ-40, OQ-218,
 * OQ-229, OQ-235, API-08, NFR-08; ADR-0006 steps 1 and 2, ADR-0007). Saga step 1: a resident's paid quote booked with a current
 * v2 hash and paymentOption online is `held` for the property's hold minutes on the injected clock, with the quoted snapshot
 * stored (never recomputed); the slot shows taken, then free from the expiry instant before any sweep, and the sweep moves the
 * hold to expired (the BKG-04 criterion). Saga step 2: the resident opens the booking's order through Receivables (purpose
 * booking, the booking as reference, no invoices, the snapshot total and entity), answered with the hosted checkout data and the
 * remaining hold; one order per booking; a lapsed hold is 409 HOLD_EXPIRED; an entity swap at the IST day boundary is 409
 * COLLECTING_ENTITY_CHANGED. Exclusive and shared paid holds under concurrency (E2E-07 shape). Permission and isolation with
 * exact denial-row counts on both routes. Synthetic data only; the fake gateway is never a real one.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let entityId: string;
let head18: string;
/** Party Hall as seeded: exclusive, per slot 1,500.00 + 18 per cent, deposit 5,000.00 (total 6,770.00). */
let hall: string;
/** A fee whose tax leaves paise for the round-off: 1,000.50 + 180.09 = 1,180.59 (round-off +41 when on). */
let oddHall: string;
/** A shared paid amenity: per head 200.00 + 18 per cent, capacity 3. */
let pavilion: string;
let pool: string;
let resident: string;
let neighbour: string;
const units: Record<string, string> = {};
const KEY_ID = 'rzp_test_SYNTHS30001';
const SWEEP_KEK = randomBytes(32);
const MINUTE = 60_000;

const ALL_DAYS = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '06:00', closes: '22:00' }));
let slotSerial = 0;
/** A distinct property-local slot (day 2 to 25 days ahead of the harness clock, hour 06:00 to 21:00): holds block slots. */
const freshSlot = () => {
  const n = slotSerial++;
  const d = new Date(`${todayIst(h)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 2 + (n % 24));
  const hour = 6 + (Math.floor(n / 24) % 16);
  return { day: d.toISOString().slice(0, 10), hhmm: `${String(hour).padStart(2, '0')}:00` };
};
/** HH:MM in Asia/Kolkata on `day`, as an ISO instant. */
const at = (day: string, hhmm: string) => {
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  return new Date(new Date(`${day}T00:00:00Z`).getTime() + (hh * 60 + mm - 330) * 60_000).toISOString();
};
const quote = (token: string | null, propertyId: string, body: object, query: Record<string, string> = {}) =>
  h.req('post', `/properties/${propertyId}/bookings/quote`, { token, body, query });
const book = (token: string | null, propertyId: string, body: object, key: string = newKey(h)) =>
  h.req('post', `/properties/${propertyId}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });
const order = (
  token: string | null,
  propertyId: string,
  bookingId: string,
  key: string | null = newKey(h),
  body: object = {},
) =>
  h.req('post', `/properties/${propertyId}/bookings/${bookingId}/payment-order`, {
    token,
    body,
    headers: key ? { 'Idempotency-Key': key } : {},
  });
const availability = (token: string, propertyId: string, amenityId: string, day: string) =>
  h.req('get', `/properties/${propertyId}/amenities/${amenityId}/availability`, {
    token,
    query: { from: day, to: day },
  });
const slotState = async (token: string, propertyId: string, amenityId: string, day: string, hhmm: string) => {
  const res = await availability(token, propertyId, amenityId, day);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body.slots as { startsAt: string; state: string }[]).find((s) => s.startsAt === at(day, hhmm))?.state;
};

/** Quote then hold a paid slot as `token` (a resident of `unitCode`); answers the quote and the creation response. */
async function hold(
  token: string,
  amenityId: string,
  unitCode: string,
  extra: Record<string, unknown> = {},
  propertyId = P,
  unitIds: Record<string, string> = units,
) {
  const { day, hhmm } = freshSlot();
  const body = { amenityId, startsAt: [at(day, hhmm)], headCount: 1, unitId: unitIds[unitCode] };
  const q = await quote(token, propertyId, body);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const res = await book(token, propertyId, {
    ...body,
    acceptedTermsHash: q.body.termsHash,
    paymentOption: 'online',
    ...extra,
  });
  return { q, res, day, hhmm, body };
}

let nextPriority = 700;
async function newHead(propertyId: string, token: string): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/charge-heads`, token, {
    name: `Amenity booking ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '999652',
    ledgerCode: 'GL-4400',
    allocationPriority: nextPriority++,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function newAmenity(
  propertyId: string,
  token: string,
  price: Record<string, unknown>,
  shape: Record<string, unknown> = { mode: 'exclusive' },
): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/amenities`, token, {
    name: `Hall ${h.ids.next().slice(-6)}`,
    category: 'Hall',
    ...shape,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const base = `/properties/${propertyId}/amenities/${id}`;
  expect((await putAmenityWrite(h, `${base}/schedule`, token, { windows: ALL_DAYS })).status).toBe(200);
  const priced = await putAmenityWrite(h, `${base}/price-rules`, token, price);
  expect(priced.status, JSON.stringify(priced.body)).toBe(200);
  return id;
}

let mobileSerial = 0;
/** A resident with an owner occupancy of `unitCode`, signed in to the property now (a fresh consumer token). */
async function consumerFor(propertyId: string, unitCode: string, token = admin): Promise<string> {
  const mobile = `+9198000031${String(10 + mobileSerial++).padStart(2, '0')}`;
  const name = `Slice Three Resident ${mobileSerial}`;
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,2026-01-01,,no`].join('\r\n') + '\r\n';
  const imported = await csvPost(h, `/properties/${propertyId}/members/import?invite=true`, token, csv);
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId });
}

/** The BKG-04 stale-hold sweep of the tenant, as the worker's tenant child runs it (ps_app under the tenant's RLS; the harness clock). */
const sweep = () =>
  withTenantTransaction(h.db.appPool, { tenantId: a.tenantId }, (tx) =>
    new BookingScheduledJobs({
      uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: SWEEP_KEK, ids: h.ids, clock: h.clock }),
      clock: h.clock,
      ids: h.ids,
      batchSize: 500,
    }).sweepStaleHoldBatch(a.tenantId),
  );

const statusOf = async (bookingId: string) =>
  (await sql<{ status: string }>(h, `SELECT status FROM bookings.booking WHERE id = $1`, [bookingId]))[0]?.status;
const paymentsOf = (bookingId: string) =>
  sql<{
    id: string;
    purpose: string;
    state: string;
    amount: string;
    invoices: unknown;
    entity: string;
    opened_by: string;
    account_id: string;
    gateway_order_id: string;
  }>(
    h,
    `SELECT id, purpose, state, amount_minor::text AS amount, order_invoice_ids AS invoices, collecting_entity_id AS entity,
            opened_by, account_id, gateway_order_id
       FROM receivables.payment WHERE booking_reference = $1 ORDER BY created_at`,
    [bookingId],
  );
const denials = async (entity: string) => Number((await denialRows(h, entity))[0]!.n);

async function setRoundOff(propertyId: string, on: boolean) {
  const settings = await h.get(`/properties/${propertyId}/billing-settings`, admin);
  const patched = await h.patch(`/properties/${propertyId}/billing-settings`, admin, {
    version: settings.body.version,
    roundOffEnabled: on,
  });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
}

async function setHoldMinutes(propertyId: string, holdMinutes: number) {
  const current = await h.get(`/properties/${propertyId}/booking-settings`, admin);
  const patched = await h.patch(`/properties/${propertyId}/booking-settings`, admin, {
    holdMinutes,
    version: current.body.version,
  });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower H' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = Array.from({ length: 8 }, (_, i) => `H-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower H,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  entityId = (
    await expectStatus(
      await h.req('post', `/properties/${P}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Slice Three Hold Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: KEY_ID, keySecret: 'SYNTH-KEY-SECRET-S3-0001', webhookSecret: 'SYNTH-WEBHOOK-SECRET-S3-0001' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  head18 = await newHead(P, admin);
  hall = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', deposit: '500000', chargeHeadId: head18 });
  oddHall = await newAmenity(P, admin, { basis: 'per_slot', standard: '100050', chargeHeadId: head18 });
  pavilion = await newAmenity(
    P,
    admin,
    { basis: 'per_head', standard: '20000', chargeHeadId: head18 },
    { mode: 'shared', capacity: 3 },
  );
  pool = await newAmenity(P, admin, { basis: 'free', standard: '0' });
  resident = await consumerFor(P, 'H-1');
  neighbour = await consumerFor(P, 'H-2');
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('BKG-04 acceptance: a paid hold expires after 10 minutes on a simulated clock and the slot shows free', () => {
  it('BKG-04: held for the default 10 minutes; taken in availability; free from the expiry instant while still held; the sweep expires it', async () => {
    const tok = await consumerFor(P, 'H-3');
    const before = h.clock.now().getTime();
    const { res, day, hhmm } = await hold(tok, hall, 'H-3');
    const after = h.clock.now().getTime();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expectDocumented('createBooking', res, 'paid hold');
    expectShape('Booking', res.body, 'paid hold');
    expect(res.body).toMatchObject({ status: 'held', paymentOption: 'online' });
    const expires = new Date(res.body.holdExpiresAt as string).getTime();
    expect(expires).toBeGreaterThanOrEqual(before + 10 * MINUTE - 1000);
    expect(expires).toBeLessThanOrEqual(after + 10 * MINUTE + 1000);
    expect(await slotState(tok, P, hall, day, hhmm)).toBe('taken');
    const moved = expires - h.clock.now().getTime() + 1000;
    h.clock.advanceMs(moved);
    try {
      expect(await slotState(tok, P, hall, day, hhmm)).toBe('free');
      expect(await statusOf(res.body.id as string)).toBe('held');
      const late = await order(tok, P, res.body.id as string);
      expect([late.status, late.body.error?.code]).toEqual([409, 'HOLD_EXPIRED']);
      expectDocumented('openBookingPaymentOrder', late, 'lapsed hold');
      const swept = await sweep();
      expect(swept.outcome.expired).toBeGreaterThanOrEqual(1);
      expect(await statusOf(res.body.id as string)).toBe('expired');
      const events = await sql<{ type: string }>(
        h,
        `SELECT type FROM bookings.outbox_event WHERE aggregate_id = $1 ORDER BY occurred_at, id`,
        [res.body.id],
      );
      expect(events.map((e) => e.type)).toEqual(['bookings.booking.created.v1', 'bookings.booking.expired.v1']);
      expect(await slotState(tok, P, hall, day, hhmm)).toBe('free');
    } finally {
      h.clock.advanceMs(-moved);
    }
  });

  it('BKG-04: the hold minutes are the stored property setting (15 here), not a constant', async () => {
    await setHoldMinutes(P, 15);
    try {
      const before = h.clock.now().getTime();
      const { res } = await hold(resident, hall, 'H-1');
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const expires = new Date(res.body.holdExpiresAt as string).getTime();
      expect(expires).toBeGreaterThanOrEqual(before + 15 * MINUTE - 1000);
      expect(expires).toBeLessThanOrEqual(h.clock.now().getTime() + 15 * MINUTE + 1000);
    } finally {
      await setHoldMinutes(P, 10);
    }
  });
});

describe('BR-BKG-08 / OQ-229 the stored snapshot equals the quote', () => {
  it('OQ-229 / OQ-235: fee, tax, deposit, round-off, total, head, rate, HSN/SAC, line description, entity and the priced day are stored as quoted', async () => {
    await setRoundOff(P, true);
    try {
      const { q, res } = await hold(resident, oddHall, 'H-1');
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(q.body).toMatchObject({ fee: '100050', tax: '18009', roundOff: '41', total: '118100' });
      const [row] = await sql<Record<string, unknown>>(
        h,
        `SELECT fee_minor::text AS fee, tax_minor::text AS tax, deposit_minor::text AS deposit,
                round_off_minor::text AS "roundOff", total_minor::text AS total, payment_option, charge_head_id,
                tax_rate_bp, hsn_sac, line_description, round_off_enabled, collecting_entity_id, priced_on::text AS priced_on,
                status
           FROM bookings.booking WHERE id = $1`,
        [res.body.id],
      );
      expect(row).toEqual({
        fee: q.body.fee,
        tax: q.body.tax,
        deposit: q.body.deposit,
        roundOff: q.body.roundOff,
        total: q.body.total,
        payment_option: 'online',
        charge_head_id: q.body.charge.chargeHeadId,
        tax_rate_bp: q.body.charge.taxRateBp,
        hsn_sac: q.body.charge.hsnSac,
        line_description: q.body.charge.lineDescription,
        round_off_enabled: q.body.charge.roundOffEnabled,
        collecting_entity_id: q.body.charge.collectingEntityId,
        priced_on: todayIst(h),
        status: 'held',
      });
      expect(res.body).toMatchObject({
        fee: q.body.fee,
        tax: q.body.tax,
        deposit: q.body.deposit,
        roundOff: q.body.roundOff,
        total: q.body.total,
        charge: { ...q.body.charge, pricedOn: todayIst(h) },
      });
      // The reads show the same snapshot to the resident and to staff.
      const mine = await h.req('get', `/me/bookings/${res.body.id}`, { token: resident, query: { propertyId: P } });
      const staff = await h.get(`/properties/${P}/bookings/${res.body.id}`, admin);
      for (const read of [mine, staff]) {
        expect(read.status, JSON.stringify(read.body)).toBe(200);
        expectShape('Booking', read.body, 'booking read');
        expect(read.body).toMatchObject({ total: '118100', roundOff: '41', charge: res.body.charge });
      }
    } finally {
      await setRoundOff(P, false);
    }
  });

  it('BKG-03: a free booking reads paymentOption, charge and holdExpiresAt null, round-off 0, and is confirmed as in I3', async () => {
    const { day, hhmm } = freshSlot();
    const body = { amenityId: pool, startsAt: [at(day, hhmm)], headCount: 1, unitId: units['H-1'] };
    const q = await quote(resident, P, body);
    const res = await book(resident, P, { ...body, acceptedTermsHash: q.body.termsHash });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      status: 'confirmed',
      paymentOption: null,
      charge: null,
      holdExpiresAt: null,
      roundOff: '0',
      total: '0',
    });
  });
});

describe('OQ-40 / BKG-02 what a paid hold still refuses', () => {
  const writes = async (amenityId: string) =>
    (
      await sql<{ n: string }>(h, `SELECT count(*)::text AS n FROM bookings.booking WHERE amenity_id = $1`, [amenityId])
    )[0]!.n;

  // A6 (I6 slice 4, OQ-213): account_credit from a resident is held now (bookings-i6s4-saga.int.test.ts); offline, no option
  // and staff online keep the interim refusal.
  it('OQ-40: offline from a resident, online from staff and no option at all stay 422 PAID_BOOKING_NOT_AVAILABLE; nothing written', async () => {
    const am = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: head18 });
    for (const paymentOption of ['offline', undefined]) {
      const { res } = await hold(resident, am, 'H-1', { paymentOption });
      expect([res.status, res.body.error?.code], String(paymentOption)).toEqual([422, 'PAID_BOOKING_NOT_AVAILABLE']);
      expect(res.body.error.details).toEqual([{ totalMinor: '177000' }]);
    }
    // Staff naming online for the resident's member (the member of the resident's own hold on the hall).
    const memberId = (await hold(resident, hall, 'H-1')).res.body.memberId as string;
    const { day, hhmm } = freshSlot();
    const body = { amenityId: am, startsAt: [at(day, hhmm)], headCount: 1, unitId: units['H-1'] };
    const q = await quote(admin, P, body);
    const staffHold = await book(admin, P, {
      ...body,
      memberId,
      acceptedTermsHash: q.body.termsHash,
      paymentOption: 'online',
    });
    expect([staffHold.status, staffHold.body.error?.code]).toEqual([422, 'PAID_BOOKING_NOT_AVAILABLE']);
    expect(await writes(am)).toBe('0');
  });

  it('BKG-02: a stale hash (the price changed) and a v1 hash (quoted while the amenity was free) are 409 TERMS_CHANGED with online; nothing written', async () => {
    const am = await newAmenity(P, admin, { basis: 'free', standard: '0' });
    const { day, hhmm } = freshSlot();
    const body = { amenityId: am, startsAt: [at(day, hhmm)], headCount: 1, unitId: units['H-1'] };
    const v1 = await quote(resident, P, body);
    expect(v1.body.termsVersion).toBe(1);
    const rule = { basis: 'per_slot', standard: '150000', chargeHeadId: head18 };
    expect((await putAmenityWrite(h, `/properties/${P}/amenities/${am}/price-rules`, admin, rule)).status).toBe(200);
    const v2 = await quote(resident, P, body);
    expect(v2.body.termsVersion).toBe(2);
    expect(
      (await putAmenityWrite(h, `/properties/${P}/amenities/${am}/price-rules`, admin, { ...rule, standard: '160000' }))
        .status,
    ).toBe(200);
    for (const hash of [v1.body.termsHash, v2.body.termsHash]) {
      const res = await book(resident, P, { ...body, acceptedTermsHash: hash, paymentOption: 'online' });
      expect([res.status, res.body.error?.code]).toEqual([409, 'TERMS_CHANGED']);
    }
    expect(await writes(am)).toBe('0');
  });

  it('BKG-03 / BKG-04: a free selection naming a payment option, and an unknown option, are 400 VALIDATION_FAILED', async () => {
    const before = await writes(pool);
    const { day, hhmm } = freshSlot();
    const body = { amenityId: pool, startsAt: [at(day, hhmm)], headCount: 1, unitId: units['H-1'] };
    const q = await quote(resident, P, body);
    const named = await book(resident, P, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' });
    expect([named.status, named.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    const unknown = await book(resident, P, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'cheque' });
    expect([unknown.status, unknown.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(await writes(pool)).toBe(before);
  });
});

describe('BKG-04 / PAY-01 saga step 2: the resident opens the payment order of the hold', () => {
  it('PAY-01 / OQ-218: 201 with the checkout data only, the snapshot total, the hold expiry and the remaining hold; Receivables stores a booking order with no invoices', async () => {
    const { res } = await hold(resident, hall, 'H-1');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const bookingId = res.body.id as string;
    const o = await order(resident, P, bookingId);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    expectDocumented('openBookingPaymentOrder', o, 'order');
    expectShape('BookingPaymentOrder', o.body, 'order');
    expect(o.body).toMatchObject({
      bookingId,
      state: 'initiated',
      amount: '677000',
      currency: 'INR',
      checkout: { provider: 'razorpay', keyId: KEY_ID },
      holdExpiresAt: res.body.holdExpiresAt,
    });
    expect(o.body.checkoutTimeoutSeconds).toBeGreaterThan(500);
    expect(o.body.checkoutTimeoutSeconds).toBeLessThanOrEqual(600);
    expect(JSON.stringify(o.body)).not.toMatch(/SYNTH-KEY-SECRET|SYNTH-WEBHOOK-SECRET/);
    const [payment, ...more] = await paymentsOf(bookingId);
    expect(more).toHaveLength(0);
    expect(payment).toMatchObject({
      id: o.body.paymentId,
      purpose: 'booking',
      state: 'initiated',
      amount: '677000',
      invoices: null,
      entity: entityId,
      opened_by: 'consumer',
      account_id: (await accountOf(h, P, units['H-1']!))!.id,
      gateway_order_id: o.body.checkout.orderId,
    });
    // OQ-183: the checkout return page reads the payment; nothing confirms the booking in this slice.
    const mine = await h.req('get', `/me/payments/${o.body.paymentId}`, { token: resident, query: { propertyId: P } });
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(await statusOf(bookingId)).toBe('held');
  });

  it('ADR-0007: the same key answers the first answer; another body or another booking with it is 422 IDEMPOTENCY_KEY_REUSED; a missing key is 400', async () => {
    const first = (await hold(resident, hall, 'H-1')).res.body.id as string;
    const second = (await hold(resident, hall, 'H-1')).res.body.id as string;
    const key = newKey(h);
    const a1 = await order(resident, P, first, key);
    expect(a1.status, JSON.stringify(a1.body)).toBe(201);
    const a2 = await order(resident, P, first, key);
    // I6 slice 3 fix F3 (OQ-218): a replay answers the hold remaining at the replay; everything else is the first answer.
    const { checkoutTimeoutSeconds: t1, ...first1 } = a1.body;
    const { checkoutTimeoutSeconds: t2, ...first2 } = a2.body;
    expect([a2.status, first2]).toEqual([201, first1]);
    expect(t2).toBeLessThanOrEqual(t1);
    // I6 slice 3 fix F6: the body is strict (method, convenienceFee); another valid body with the key is the reuse.
    const otherBody = await order(resident, P, first, key, { method: 'upi' });
    expect([otherBody.status, otherBody.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const otherBooking = await order(resident, P, second, key);
    expect([otherBooking.status, otherBooking.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const missing = await order(resident, P, first, null);
    expect([missing.status, missing.body.error?.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    expect(await paymentsOf(first)).toHaveLength(1);
  });

  it('OQ-147: asking again with a new key answers the same order (one order per booking, no second gateway order)', async () => {
    const id = (await hold(resident, hall, 'H-1')).res.body.id as string;
    const o1 = await order(resident, P, id);
    const o2 = await order(resident, P, id);
    expect(o1.status).toBe(201);
    expect(o2.status).toBe(201);
    expect(o2.body.paymentId).toBe(o1.body.paymentId);
    expect(o2.body.checkout.orderId).toBe(o1.body.checkout.orderId);
    expect(await paymentsOf(id)).toHaveLength(1);
  });

  it('BKG-04: a free (confirmed) booking has no order to open: 409 INVALID_STATE', async () => {
    const { day, hhmm } = freshSlot();
    const body = { amenityId: pool, startsAt: [at(day, hhmm)], headCount: 1, unitId: units['H-1'] };
    const q = await quote(resident, P, body);
    const free = await book(resident, P, { ...body, acceptedTermsHash: q.body.termsHash });
    const res = await order(resident, P, free.body.id as string);
    expect([res.status, res.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    expectDocumented('openBookingPaymentOrder', res, 'free booking');
  });
});

describe('BR-ACC-01 / NFR-08 permission and isolation of both routes, with exact denial-row counts', () => {
  it('BR-ACC-01: every staff role is 403 on the order (no denial row); no token is 401; a malformed id is 404 (H-2)', async () => {
    const id = (await hold(resident, hall, 'H-1')).res.body.id as string;
    const before = await denials(id);
    for (const persona of [a.admin, a.pm, a.accountant, a.frontDesk, a.auditor]) {
      const res = await order(await freshToken(h, persona), P, id);
      expect([res.status, res.body.error?.code], persona.role).toEqual([403, 'FORBIDDEN']);
    }
    expect(await denials(id)).toBe(before);
    expect((await order(null, P, id)).status).toBe(401);
    expect((await order(resident, P, 'not-a-booking')).status).toBe(404);
    expect(await paymentsOf(id)).toHaveLength(0);
  });

  it("@isolation BR-ACC-01: the neighbour's order of the resident's hold is 404 with exactly one denial row; nothing is ordered", async () => {
    const id = (await hold(resident, hall, 'H-1')).res.body.id as string;
    const before = await denials(id);
    const res = await order(neighbour, P, id);
    expect([res.status, res.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    expect(await denials(id)).toBe(before + 1);
    expect(await paymentsOf(id)).toHaveLength(0);
  });

  it('@isolation NFR-08: another property and another tenant are 404 with one denial row each, on the order and on the paid hold', async () => {
    const id = (await hold(resident, hall, 'H-1')).res.body.id as string;
    let before = await denials(id);
    const otherProperty = await order(resident, a.p2, id);
    expect([otherProperty.status, otherProperty.body.error?.code]).toEqual([404, 'NOT_FOUND']);
    expect(await denials(id)).toBe(before + 1);
    before = await denials(id);
    for (const token of [await freshToken(h, b.admin), await freshToken(h, b.consumer)]) {
      const res = await order(token, P, id);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    }
    expect(await denials(id)).toBe(before + 2);
    expect(await paymentsOf(id)).toHaveLength(0);

    // The paid hold itself (creation names no booking yet: the denial row is the tenant's): Alpha's resident on another
    // property, and Beta's consumer and admin on Alpha's hall, are the audited 404, nothing written.
    const tenantDenials = async (tenantId: string) =>
      Number(
        (
          await sql<{ n: string }>(
            h,
            `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND tenant_id = $1`,
            [tenantId],
          )
        )[0]!.n,
      );
    const { day, hhmm } = freshSlot();
    const paidBody = {
      amenityId: hall,
      startsAt: [at(day, hhmm)],
      headCount: 1,
      unitId: units['H-1'],
      acceptedTermsHash: 'a'.repeat(64),
      paymentOption: 'online',
    };
    const alphaBefore = await tenantDenials(a.tenantId);
    const elsewhere = await book(resident, a.p2, paidBody);
    expect(elsewhere.status, JSON.stringify(elsewhere.body)).toBe(404);
    expect(await tenantDenials(a.tenantId)).toBe(alphaBefore + 1);
    const betaBefore = await tenantDenials(b.tenantId);
    for (const token of [await freshToken(h, b.admin), await freshToken(h, b.consumer)]) {
      const res = await book(token, P, paidBody);
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    }
    expect(await tenantDenials(b.tenantId)).toBe(betaBefore + 2);
    const rows = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM bookings.booking WHERE amenity_id = $1 AND starts_at = $2`,
      [hall, at(day, hhmm)],
    );
    expect(rows[0]!.n).toBe('0');
  });
});

describe('OQ-235 / R10 an entity swap at the IST day boundary between hold and order', () => {
  it('OQ-235: held at 23:55 IST under the old entity, ordered at 00:00:30 under the new one: 409 COLLECTING_ENTITY_CHANGED; no order', async () => {
    const real = new Date(`${todayIst(h)}T00:00:00Z`);
    real.setUTCDate(real.getUTCDate() + 1);
    const D = real.toISOString().slice(0, 10);
    h.clock.setAt(new Date(`${D}T18:20:00Z`)); // 23:50 IST
    try {
      const tok = await freshToken(h, a.admin);
      const p = await makeProperty(h, tok, 'S3 Boundary');
      const am = await newAmenity(p.id, tok, {
        basis: 'per_slot',
        standard: '150000',
        chargeHeadId: await newHead(p.id, tok),
      });
      const res1 = await consumerFor(p.id, 'Q-001', tok);
      // Without a gateway credential the entity is the snapshot's, so the order reaches the credential check (422).
      const plain = await hold(res1, am, 'Q-001', {}, p.id, p.units);
      expect(plain.res.status, JSON.stringify(plain.res.body)).toBe(201);
      const noGateway = await order(res1, p.id, plain.res.body.id as string);
      expect([noGateway.status, noGateway.body.error?.code]).toEqual([422, 'GATEWAY_NOT_CONFIGURED']);
      const cur = await h.get(`/properties/${p.id}/collecting-entities/${p.entityId}`, tok);
      const successor = await h.req('post', `/properties/${p.id}/collecting-entities`, {
        token: tok,
        body: {
          legalName: 'Slice Three Successor Trust',
          taxRegistration: newGstin(),
          bank: BANK,
          replacesEntityId: p.entityId,
          replacesVersion: cur.body.version,
        },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(successor.status, JSON.stringify(successor.body)).toBe(201);
      h.clock.setAt(new Date(`${D}T18:25:00Z`)); // 23:55 IST
      const held = await hold(res1, am, 'Q-001', {}, p.id, p.units);
      expect(held.res.status, JSON.stringify(held.res.body)).toBe(201);
      expect(held.res.body.charge).toMatchObject({ collectingEntityId: p.entityId, pricedOn: D });
      h.clock.setAt(new Date(`${D}T18:30:30Z`)); // 00:00:30 IST the next day: the successor is in force
      const swapped = await order(res1, p.id, held.res.body.id as string);
      expect([swapped.status, swapped.body.error?.code]).toEqual([409, 'COLLECTING_ENTITY_CHANGED']);
      expectDocumented('openBookingPaymentOrder', swapped, 'entity swap');
      expect(await paymentsOf(held.res.body.id as string)).toHaveLength(0);
      expect(await statusOf(held.res.body.id as string)).toBe('held');
    } finally {
      h.clock.reset();
      admin = await freshToken(h, a.admin);
    }
  });
});

describe('API-08 the booking reads that now carry the charge', () => {
  it('API-08: fields keeps only the named top-level fields (id always) on GET booking, /me/bookings/{id} and the lists; include changes nothing', async () => {
    const { res } = await hold(resident, hall, 'H-1');
    const id = res.body.id as string;
    const one = await h.req('get', `/properties/${P}/bookings/${id}`, {
      token: admin,
      query: { fields: 'total,charge' },
    });
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(Object.keys(one.body).sort()).toEqual(['charge', 'id', 'total']);
    const mine = await h.req('get', `/me/bookings/${id}`, {
      token: resident,
      query: { propertyId: P, fields: 'holdExpiresAt,paymentOption' },
    });
    expect(Object.keys(mine.body).sort()).toEqual(['holdExpiresAt', 'id', 'paymentOption']);
    const list = await h.req('get', `/me/bookings`, { token: resident, query: { propertyId: P, fields: 'status' } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    for (const item of list.body.items as Record<string, unknown>[])
      expect(Object.keys(item).sort()).toEqual(['id', 'status']);
    const staffList = await h.req('get', `/properties/${P}/bookings`, {
      token: admin,
      query: { amenityId: hall, fields: 'total' },
    });
    for (const item of staffList.body.items as Record<string, unknown>[])
      expect(Object.keys(item).sort()).toEqual(['id', 'total']);
    const all = await h.get(`/properties/${P}/bookings/${id}`, admin);
    const included = await h.req('get', `/properties/${P}/bookings/${id}`, { token: admin, query: { include: 'x' } });
    expect(included.body).toEqual(all.body);
    const tooLong = await h.req('get', `/properties/${P}/bookings/${id}`, {
      token: admin,
      query: { fields: 'x'.repeat(501) },
    });
    expect(tooLong.status).toBe(400);
  });
});

describe('@concurrency BR-BKG-01 / BR-BKG-02 paid holds under parallel load (E2E-07 shape)', () => {
  it('@concurrency E2E-07: 50 parallel paid holds on one exclusive slot: exactly one held, 49 BOOKING_SLOT_TAKEN', async () => {
    const am = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: head18 });
    const { day, hhmm } = freshSlot();
    const body = { amenityId: am, startsAt: [at(day, hhmm)], headCount: 1, unitId: units['H-1'] };
    const q = await quote(resident, P, body);
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        book(resident, P, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409 && r.body.error.code === 'BOOKING_SLOT_TAKEN')).toHaveLength(49);
    const rows = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM bookings.booking WHERE amenity_id = $1 AND status = 'held'`,
      [am],
    );
    expect(rows[0]!.n).toBe('1');
  }, 180_000);

  it('@concurrency BR-BKG-02: 8 parallel paid per-head holds on capacity 3 hold exactly 3; after the holds lapse (before the sweep) 3 more fit', async () => {
    const tok = await consumerFor(P, 'H-4');
    const { day, hhmm } = freshSlot();
    const body = { amenityId: pavilion, startsAt: [at(day, hhmm)], headCount: 1, unitId: units['H-4'] };
    const q = await quote(tok, P, body);
    const attempt = (hash: string) =>
      Promise.all(
        Array.from({ length: 8 }, () => book(tok, P, { ...body, acceptedTermsHash: hash, paymentOption: 'online' })),
      );
    const first = await attempt(q.body.termsHash as string);
    expect(first.filter((r) => r.status === 201)).toHaveLength(3);
    expect(first.filter((r) => r.status === 422 && r.body.error.code === 'CAPACITY_EXCEEDED')).toHaveLength(5);
    const heads = async () =>
      (
        await sql<{ n: string }>(
          h,
          `SELECT coalesce(sum(head_count), 0)::text AS n FROM bookings.booking
            WHERE amenity_id = $1 AND starts_at = $2 AND status = 'held' AND hold_expires_at > $3`,
          [pavilion, at(day, hhmm), h.clock.now()],
        )
      )[0]!.n;
    expect(await heads()).toBe('3');
    const moved = 10 * MINUTE + 1000;
    h.clock.advanceMs(moved);
    try {
      const again = await quote(tok, P, body);
      const second = await attempt(again.body.termsHash as string);
      expect(second.filter((r) => r.status === 201)).toHaveLength(3);
      expect(await heads()).toBe('3');
    } finally {
      h.clock.advanceMs(-moved);
    }
  }, 180_000);
});
