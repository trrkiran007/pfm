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
import { BANK, newGstin, newKey, sql } from './support/receivables-s2';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 3 fix pass over HTTP and PostgreSQL (BKG-04, BKG-08, PAY-01, PAY-09, BR-ACC-02, BR-BKG-05, OQ-210, OQ-216, OQ-218,
 * OQ-246, OQ-247, ADR-0007; owner rulings R15, R16, R17). F1 one Idempotency-Key used concurrently on two bookings answers 201,
 * 422 IDEMPOTENCY_KEY_REUSED or 409 IDEMPOTENCY_IN_PROGRESS, never 500. F2 a held booking cancelled by the consumer or staff
 * records and announces refund 0. F3 a replay answers the hold remaining at the replay (0 once lapsed). E2 the order with less
 * than a second left is 409 HOLD_EXPIRED and the timeout is whole seconds rounded down. F4 a booking made for a slot after a
 * future move-in cannot be paid today (422 BOOKING_ACCOUNT_NOT_VISIBLE). F5 a paid total of 0 after round-off is 422
 * BOOKING_CHARGE_NOT_POSTABLE amount_not_postable at quote and hold. F6 the I5 convenience fee: flag off nothing changes; on with
 * a payer-borne method the quote shows it and the order is the total plus the fee restricted to the method (a replay keeps
 * it); on with every method absorbed nothing changes; a fee changed since the quote is 409 CONVENIENCE_FEE_CHANGED. F8 an
 * expired or cancelled booking reads holdExpiresAt null. F10 concurrent first orders on one booking store one payment row
 * (the gateway-order count is recorded, OQ-247); the order of a booking with round-off asks the gateway for the total with
 * it. Synthetic data only; the fake gateway is never a real one.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let admin: string;
let P: string;
let head18: string;
/** Exclusive, per slot 1,500.00 + 18 per cent, deposit 5,000.00: total 6,770.00. */
let hall: string;
/** 1,000.50 + 180.09 = 1,180.59: round-off +41 to 1,181.00 when on. */
let oddHall: string;
/** 0.40 + 0.07 = 0.47: round-off -47 to 0.00 when on (R16). */
let tinyHall: string;
const units: Record<string, string> = {};
const KEY_ID = 'rzp_test_SYNTHS3F001';
const SWEEP_KEK = randomBytes(32);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ALL_DAYS = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '06:00', closes: '22:00' }));

let slotSerial = 0;
const freshSlot = () => {
  const n = slotSerial++;
  const d = new Date(`${todayIst(h)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 2 + (n % 24));
  const hour = 6 + (Math.floor(n / 24) % 16);
  return { day: d.toISOString().slice(0, 10), hhmm: `${String(hour).padStart(2, '0')}:00` };
};
const at = (day: string, hhmm: string) => {
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  return new Date(new Date(`${day}T00:00:00Z`).getTime() + (hh * 60 + mm - 330) * 60_000).toISOString();
};
const quote = (token: string, body: object) => h.req('post', `/properties/${P}/bookings/quote`, { token, body });
const book = (token: string, body: object, key: string = newKey(h)) =>
  h.req('post', `/properties/${P}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });
const order = (token: string, bookingId: string, key: string = newKey(h), body: object = {}) =>
  h.req('post', `/properties/${P}/bookings/${bookingId}/payment-order`, {
    token,
    body,
    headers: { 'Idempotency-Key': key },
  });
const cancel = (token: string, bookingId: string, version: number, reason?: string) =>
  h.req('post', `/properties/${P}/bookings/${bookingId}/cancel`, {
    token,
    body: { version, ...(reason ? { reason } : {}) },
    headers: { 'Idempotency-Key': newKey(h) },
  });

async function hold(token: string, amenityId: string, unitCode: string, slot = freshSlot()) {
  const body = { amenityId, startsAt: [at(slot.day, slot.hhmm)], headCount: 1, unitId: units[unitCode] };
  const q = await quote(token, body);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const res = await book(token, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { q, res, id: res.body.id as string };
}

let nextPriority = 760;
async function newHead(token: string): Promise<string> {
  const res = await h.post(`/properties/${P}/charge-heads`, token, {
    name: `Amenity booking ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '999652',
    ledgerCode: 'GL-4400',
    allocationPriority: nextPriority++,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}
async function newAmenity(token: string, price: Record<string, unknown>): Promise<string> {
  const res = await h.post(`/properties/${P}/amenities`, token, {
    name: `Hall ${h.ids.next().slice(-6)}`,
    category: 'Hall',
    mode: 'exclusive',
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const base = `/properties/${P}/amenities/${id}`;
  expect((await putAmenityWrite(h, `${base}/schedule`, token, { windows: ALL_DAYS })).status).toBe(200);
  const priced = await putAmenityWrite(h, `${base}/price-rules`, token, price);
  expect(priced.status, JSON.stringify(priced.body)).toBe(200);
  return id;
}

let mobileSerial = 0;
/** A resident with an owner occupancy of `unitCode` from `startDate` (default: long past), signed in to the property. */
async function consumerFor(unitCode: string, startDate = '2026-01-01'): Promise<string> {
  const mobile = `+9198000032${String(10 + mobileSerial++).padStart(2, '0')}`;
  const name = `Slice Three Fix Resident ${mobileSerial}`;
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,${startDate},,no`].join('\r\n') + '\r\n';
  const imported = await csvPost(h, `/properties/${P}/members/import?invite=true`, admin, csv);
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId: P });
}

const sweep = () =>
  withTenantTransaction(h.db.appPool, { tenantId: a.tenantId }, (tx) =>
    new BookingScheduledJobs({
      uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: SWEEP_KEK, ids: h.ids, clock: h.clock }),
      clock: h.clock,
      ids: h.ids,
      batchSize: 500,
    }).sweepStaleHoldBatch(a.tenantId),
  );
const paymentsOf = (bookingId: string) =>
  sql<{ id: string; amount: string; fee: string; method: string | null }>(
    h,
    `SELECT id, amount_minor::text AS amount, convenience_fee_minor::text AS fee, convenience_fee_method AS method
       FROM receivables.payment WHERE booking_reference = $1 ORDER BY created_at`,
    [bookingId],
  );
const gw = () =>
  h.built.paymentGateway as unknown as {
    orders: Map<string, { amountMinor: bigint; method?: string; notes: Readonly<Record<string, string>> }>;
  };
const gatewayOrderOf = (orderId: string) => gw().orders.get(orderId);

async function setRoundOff(on: boolean) {
  const settings = await h.get(`/properties/${P}/billing-settings`, admin);
  const patched = await h.patch(`/properties/${P}/billing-settings`, admin, {
    version: settings.body.version,
    roundOffEnabled: on,
  });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
}
const setFlag = async (key: string, enabled: boolean) => {
  const r = await h.put('/platform/feature-flags', w.platformToken, { key, enabled, tenantId: a.tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
};
const FEES = () => `/properties/${P}/payment-settings/convenience-fees`;
async function setCardRule(rule: { bearer: 'payer' | 'property'; percentBp: number }) {
  const current = await h.get(FEES(), admin);
  expect(current.status, JSON.stringify(current.body)).toBe(200);
  const res = await h.patch(FEES(), admin, {
    version: current.body.version,
    rules: { card: { bearer: rule.bearer, fixedMinor: 0, percentBp: rule.percentBp } },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower F' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = Array.from({ length: 10 }, (_, i) => `F-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower F,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entityId = (
    await expectStatus(
      await h.req('post', `/properties/${P}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Slice Three Fix Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: KEY_ID, keySecret: 'SYNTH-KEY-SECRET-S3F-0001', webhookSecret: 'SYNTH-WEBHOOK-SECRET-S3F-0001' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  head18 = await newHead(admin);
  hall = await newAmenity(admin, { basis: 'per_slot', standard: '150000', deposit: '500000', chargeHeadId: head18 });
  oddHall = await newAmenity(admin, { basis: 'per_slot', standard: '100050', chargeHeadId: head18 });
  tinyHall = await newAmenity(admin, { basis: 'per_slot', standard: '40', chargeHeadId: head18 });
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('@concurrency F1 / ADR-0007 one key used concurrently on two bookings', () => {
  it('@concurrency ADR-0007: every answer is 201, 422 IDEMPOTENCY_KEY_REUSED or 409 IDEMPOTENCY_IN_PROGRESS, never 500', async () => {
    const tok = await consumerFor('F-1');
    const seen: string[] = [];
    for (let round = 0; round < 3; round++) {
      const b1 = (await hold(tok, hall, 'F-1')).id;
      const b2 = (await hold(tok, hall, 'F-1')).id;
      const key = newKey(h);
      const results = await Promise.all([
        order(tok, b1, key),
        order(tok, b2, key),
        order(tok, b1, key),
        order(tok, b2, key),
      ]);
      for (const r of results) {
        seen.push(`${r.status}:${r.body.error?.code ?? ''}`);
        expectDocumented('openBookingPaymentOrder', r, `round ${round}`);
      }
      expect(results.filter((r) => r.status === 201).length).toBeGreaterThanOrEqual(1);
    }
    for (const s of seen) expect(['201:', '422:IDEMPOTENCY_KEY_REUSED', '409:IDEMPOTENCY_IN_PROGRESS']).toContain(s);
  }, 240_000);
});

describe('F2 / OQ-210 / OQ-216 cancelling a held booking refunds nothing', () => {
  it('BKG-08 / BR-BKG-05: the consumer cancels the held (ordered, unpaid) booking: refund 0 stored, answered and announced', async () => {
    const tok = await consumerFor('F-2');
    const { id, res } = await hold(tok, hall, 'F-2');
    expect((await order(tok, id)).status).toBe(201);
    const c = await cancel(tok, id, res.body.version as number);
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body).toMatchObject({ status: 'cancelled', refund: '0', holdExpiresAt: null });
    const [row] = await sql<{ refund: string }>(
      h,
      `SELECT refund_minor::text AS refund FROM bookings.booking WHERE id = $1`,
      [id],
    );
    expect(row!.refund).toBe('0');
    const [event] = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM bookings.outbox_event WHERE aggregate_id = $1 AND type = 'bookings.booking.cancelled.v1'`,
      [id],
    );
    expect(event!.payload).toMatchObject({ refundMinor: '0', cancelInitiator: 'consumer' });
  });

  it('BKG-08: staff cancelling a held booking record refund 0 too', async () => {
    const tok = await consumerFor('F-3');
    const { id, res } = await hold(tok, hall, 'F-3');
    const c = await cancel(admin, id, res.body.version as number, 'Asked by the resident');
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body).toMatchObject({ status: 'cancelled', refund: '0' });
  });
});

describe('F3 / E2 / OQ-218 the client timeout on the server clock', () => {
  it('OQ-218: a replay answers the hold remaining at the replay (60 s later: 60 s less), and 0 once the hold lapsed', async () => {
    const tok = await consumerFor('F-4');
    const { id } = await hold(tok, hall, 'F-4');
    const key = newKey(h);
    const first = await order(tok, id, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    h.clock.advanceMs(MINUTE);
    try {
      const again = await order(tok, id, key);
      expect(again.status).toBe(201);
      const { checkoutTimeoutSeconds: t1, ...rest1 } = first.body;
      const { checkoutTimeoutSeconds: t2, ...rest2 } = again.body;
      expect(rest2).toEqual(rest1);
      expect(t2).toBeLessThanOrEqual(t1 - 59);
      expect(t2).toBeGreaterThanOrEqual(t1 - 62);
      h.clock.advanceMs(10 * MINUTE);
      const late = await order(tok, id, key);
      expect([late.status, late.body.checkoutTimeoutSeconds]).toEqual([201, 0]);
      expectShape('BookingPaymentOrder', late.body, 'lapsed replay');
    } finally {
      h.clock.advanceMs(-11 * MINUTE);
    }
  });

  it('BKG-04 / OQ-218: with less than a second left the order is 409 HOLD_EXPIRED; with 2.5 s left the timeout is whole seconds rounded down', async () => {
    const tok = await consumerFor('F-5');
    const { id, res } = await hold(tok, hall, 'F-5');
    const expires = new Date(res.body.holdExpiresAt as string).getTime();
    try {
      h.clock.setAt(new Date(expires - 600));
      const tooLate = await order(tok, id);
      expect([tooLate.status, tooLate.body.error?.code]).toEqual([409, 'HOLD_EXPIRED']);
      h.clock.setAt(new Date(expires - 2_500));
      const inTime = await order(tok, id);
      expect(inTime.status, JSON.stringify(inTime.body)).toBe(201);
      expect(inTime.body.checkoutTimeoutSeconds).toBeGreaterThanOrEqual(0);
      expect(inTime.body.checkoutTimeoutSeconds).toBeLessThanOrEqual(2);
    } finally {
      h.clock.reset();
    }
  });
});

describe('F4 / R15 Receivables authorises the payer on its own', () => {
  it('R15 / BR-ACC-02: a resident moving in later books a slot after the move-in; paying it today is 422 BOOKING_ACCOUNT_NOT_VISIBLE, nothing ordered', async () => {
    const today = new Date(`${todayIst(h)}T00:00:00Z`).getTime();
    const moveIn = new Date(today + 5 * DAY).toISOString().slice(0, 10);
    const slotDay = new Date(today + 12 * DAY).toISOString().slice(0, 10);
    const tok = await consumerFor('F-6', moveIn);
    const { id } = await hold(tok, hall, 'F-6', { day: slotDay, hhmm: '10:00' });
    const res = await order(tok, id);
    expect([res.status, res.body.error?.code]).toEqual([422, 'BOOKING_ACCOUNT_NOT_VISIBLE']);
    expectDocumented('openBookingPaymentOrder', res, 'future move-in');
    expect(await paymentsOf(id)).toHaveLength(0);
  });
});

describe('F5 / R16 a paid total of 0 after round-off', () => {
  it('R16: 0.40 + 0.07 rounds to 0: 422 BOOKING_CHARGE_NOT_POSTABLE amount_not_postable at quote and at hold; nothing written', async () => {
    await setRoundOff(true);
    try {
      const tok = await consumerFor('F-7');
      const { day, hhmm } = freshSlot();
      const body = { amenityId: tinyHall, startsAt: [at(day, hhmm)], headCount: 1, unitId: units['F-7'] };
      const q = await quote(tok, body);
      expect([q.status, q.body.error?.code]).toEqual([422, 'BOOKING_CHARGE_NOT_POSTABLE']);
      expect(q.body.error.details).toEqual([expect.objectContaining({ code: 'amount_not_postable' })]);
      const held = await book(tok, { ...body, acceptedTermsHash: 'a'.repeat(64), paymentOption: 'online' });
      expect([held.status, held.body.error?.code]).toEqual([422, 'BOOKING_CHARGE_NOT_POSTABLE']);
      const [n] = await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM bookings.booking WHERE amenity_id = $1`,
        [tinyHall],
      );
      expect(n!.n).toBe('0');
    } finally {
      await setRoundOff(false);
    }
  });
});

describe('F6 / R17 / PAY-09 the convenience fee on paid bookings (the I5 mechanism)', () => {
  it('OQ-187: with pay.convenience_fee off (the launch default) nothing changes: no fee on the quote, a named method is ignored', async () => {
    const tok = await consumerFor('F-8');
    const { q, id } = await hold(tok, hall, 'F-8');
    expect('convenienceFees' in q.body).toBe(false);
    const o = await order(tok, id, newKey(h), { method: 'card', convenienceFee: '13540' });
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    expect(o.body.amount).toBe('677000');
    for (const field of ['convenienceFee', 'orderAmount', 'checkoutRestriction']) expect(field in o.body).toBe(false);
    expect(gatewayOrderOf(o.body.checkout.orderId)?.amountMinor).toBe(677_000n);
  });

  it('PAY-09 / R17: flag on, card passed to the payer (2 per cent): the quote shows each method; the order is the total plus the fee, restricted to card; a replay keeps the amounts; every method absorbed changes nothing', async () => {
    await setFlag('pay.convenience_fee', true);
    try {
      await setCardRule({ bearer: 'payer', percentBp: 200 });
      const tok = await consumerFor('F-9');
      const { q, id } = await hold(tok, hall, 'F-9');
      expectShape('BookingQuote', q.body, 'quote with a fee');
      expect(q.body.convenienceFees).toEqual({
        methodRequired: true,
        methods: [
          { method: 'upi', bearer: 'property', convenienceFee: '0', amountPayable: '677000' },
          { method: 'card', bearer: 'payer', convenienceFee: '13540', amountPayable: '690540' },
          { method: 'netbanking', bearer: 'property', convenienceFee: '0', amountPayable: '677000' },
          { method: 'wallet', bearer: 'property', convenienceFee: '0', amountPayable: '677000' },
        ],
      });
      const noMethod = await order(tok, id);
      // OQ-249 / OQ-258 (A7): a payer-borne fee missing from the body is 409 CONVENIENCE_FEE_CHANGED (was 400 VALIDATION_FAILED).
      expect([noMethod.status, noMethod.body.error?.code]).toEqual([409, 'CONVENIENCE_FEE_CHANGED']);
      const key = newKey(h);
      const o = await order(tok, id, key, { method: 'card', convenienceFee: '13540' });
      expect(o.status, JSON.stringify(o.body)).toBe(201);
      expectShape('BookingPaymentOrder', o.body, 'order with a fee');
      expect(o.body).toMatchObject({
        amount: '677000',
        convenienceFee: { method: 'card', amount: '13540' },
        orderAmount: '690540',
        checkoutRestriction: { method: 'card' },
      });
      expect(gatewayOrderOf(o.body.checkout.orderId)).toMatchObject({ amountMinor: 690_540n, method: 'card' });
      expect(await paymentsOf(id)).toEqual([
        expect.objectContaining({ amount: '677000', fee: '13540', method: 'card' }),
      ]);
      const replay = await order(tok, id, key, { method: 'card', convenienceFee: '13540' });
      expect(replay.status).toBe(201);
      expect(replay.body).toMatchObject({
        paymentId: o.body.paymentId,
        amount: '677000',
        convenienceFee: { method: 'card', amount: '13540' },
        orderAmount: '690540',
        checkoutRestriction: { method: 'card' },
      });

      await setCardRule({ bearer: 'property', percentBp: 0 });
      const absorbed = await hold(tok, hall, 'F-9');
      expect('convenienceFees' in absorbed.q.body).toBe(false);
      const plain = await order(tok, absorbed.id);
      expect(plain.status, JSON.stringify(plain.body)).toBe(201);
      expect('convenienceFee' in plain.body).toBe(false);
      expect(gatewayOrderOf(plain.body.checkout.orderId)?.amountMinor).toBe(677_000n);
    } finally {
      await setCardRule({ bearer: 'property', percentBp: 0 });
      await setFlag('pay.convenience_fee', false);
    }
  });

  it('R17 / R10: a fee changed between the quote and the order is 409 CONVENIENCE_FEE_CHANGED; nothing is ordered', async () => {
    await setFlag('pay.convenience_fee', true);
    try {
      await setCardRule({ bearer: 'payer', percentBp: 200 });
      const tok = await consumerFor('F-10');
      const { q, id } = await hold(tok, hall, 'F-10');
      const shown = (q.body.convenienceFees.methods as { method: string; convenienceFee: string }[]).find(
        (m) => m.method === 'card',
      )!.convenienceFee;
      await setCardRule({ bearer: 'payer', percentBp: 300 });
      const res = await order(tok, id, newKey(h), { method: 'card', convenienceFee: shown });
      expect([res.status, res.body.error?.code]).toEqual([409, 'CONVENIENCE_FEE_CHANGED']);
      expectDocumented('openBookingPaymentOrder', res, 'fee changed');
      expect(await paymentsOf(id)).toHaveLength(0);
    } finally {
      await setCardRule({ bearer: 'property', percentBp: 0 });
      await setFlag('pay.convenience_fee', false);
    }
  });
});

describe('F8 holdExpiresAt is null unless held', () => {
  it('BKG-04: an expired booking and a cancelled one read holdExpiresAt null on the staff and consumer reads', async () => {
    const tok = await consumerFor('F-5');
    const lapsing = await hold(tok, hall, 'F-5');
    const moved = 10 * MINUTE + 1000;
    h.clock.advanceMs(moved);
    try {
      expect((await sweep()).outcome.expired).toBeGreaterThanOrEqual(1);
    } finally {
      h.clock.advanceMs(-moved);
    }
    const cancelled = await hold(tok, hall, 'F-5');
    expect((await cancel(tok, cancelled.id, cancelled.res.body.version as number)).status).toBe(200);
    for (const [id, status] of [
      [lapsing.id, 'expired'],
      [cancelled.id, 'cancelled'],
    ] as const) {
      const staff = await h.get(`/properties/${P}/bookings/${id}`, admin);
      const mine = await h.req('get', `/me/bookings/${id}`, { token: tok, query: { propertyId: P } });
      for (const read of [staff, mine]) {
        expect(read.status, JSON.stringify(read.body)).toBe(200);
        expect(read.body).toMatchObject({ status, holdExpiresAt: null });
      }
    }
  });
});

describe('F10 the order amount and concurrent first orders (OQ-147, OQ-247)', () => {
  it('BR-MNY-02: the order of a booking with round-off asks the gateway for the total with it (1,181.00, not 1,180.59)', async () => {
    await setRoundOff(true);
    try {
      const tok = await consumerFor('F-1');
      const { id, res } = await hold(tok, oddHall, 'F-1');
      expect(res.body).toMatchObject({ roundOff: '41', total: '118100' });
      const o = await order(tok, id);
      expect(o.status, JSON.stringify(o.body)).toBe(201);
      expect(o.body.amount).toBe('118100');
      expect(gatewayOrderOf(o.body.checkout.orderId)?.amountMinor).toBe(118_100n);
      expect(await paymentsOf(id)).toEqual([expect.objectContaining({ amount: '118100' })]);
    } finally {
      await setRoundOff(false);
    }
  });

  it('@concurrency OQ-147 / OQ-247: 8 first orders with different keys on one booking store one payment and answer one order (gateway orders created are recorded)', async () => {
    const tok = await consumerFor('F-2');
    const { id } = await hold(tok, hall, 'F-2');
    const before = gw().orders.size;
    const results = await Promise.all(Array.from({ length: 8 }, () => order(tok, id)));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
    expect(new Set(results.map((r) => r.body.paymentId)).size).toBe(1);
    expect(new Set(results.map((r) => r.body.checkout.orderId)).size).toBe(1);
    expect(await paymentsOf(id)).toHaveLength(1);
    const created = gw().orders.size - before;
    expect(created).toBeGreaterThanOrEqual(1);
    expect(created).toBeLessThanOrEqual(8);
    console.info(`OQ-247: ${created} gateway orders for 8 concurrent first orders of one booking`);
  }, 120_000);
});
