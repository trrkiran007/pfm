import { randomBytes } from 'node:crypto';
import { BookingScheduledJobs } from '@propsquare/application-bookings';
import { TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import type { FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import { withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { expectMoneyIdentities, sagaConsumers } from './support/saga';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 4 over HTTP and PostgreSQL (ADR-0006 steps 3 to 6; BKG-04, BKG-07, AMN-04, BR-BKG-01, BR-BKG-02, BR-BKG-03,
 * BR-PAY-02, BR-MNY-04, BR-MNY-05, BR-BIL-05, OQ-09, OQ-142, OQ-212, OQ-213, OQ-216, OQ-217, OQ-236, OQ-247, NFR-08). The paid
 * booking saga end to end with the fake gateway and the two saga consumers driven as the worker drives them: a capture posts the
 * booking payment with its whole lot reserved for the booking; Bookings decides (confirmed, pending approval, or unplaced with the
 * money left as credit); Receivables posts the booking invoice from the snapshot, settles it from the reserved lot and releases the
 * reservation; a reversal compensates. Pay from credit reserves usable credit and confirms. The mandatory concurrency harness of
 * the plan runs here (`@concurrency`). BR-MNY-04 is asserted after every scenario. Synthetic data only; the fake gateway is never a
 * real one.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let entityId: string;
let credentialId: string;
let head18: string;
/** Exclusive, per slot 1,500.00 + 18 per cent, deposit 5,000.00 (total 6,770.00), auto-confirm. */
let hall: string;
/** The same charge on a staff-approval amenity. */
let approvalHall: string;
/** Shared, per head 200.00 + 18 per cent (236.00), capacity 3. */
let pavilion: string;
const units: Record<string, string> = {};
const KEY_ID = 'rzp_test_SYNTHS40401';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S4-0401';
const SWEEP_KEK = randomBytes(32);
const ALL_DAYS = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '06:00', closes: '22:00' }));

let slotSerial = 0;
/** A distinct property-local slot (2 to 25 days ahead of the harness clock, 06:00 to 21:00). */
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
const gw = () => h.built.paymentGateway as unknown as FakePaymentGateway;
const quote = (token: string, body: object) => h.req('post', `/properties/${P}/bookings/quote`, { token, body });
const book = (token: string, body: object, key: string = newKey(h)) =>
  h.req('post', `/properties/${P}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });
const order = (token: string, bookingId: string, key: string = newKey(h)) =>
  h.req('post', `/properties/${P}/bookings/${bookingId}/payment-order`, {
    token,
    body: {},
    headers: { 'Idempotency-Key': key },
  });
const payFromCredit = (
  token: string | null,
  bookingId: string,
  key: string | null = newKey(h),
  body: object = {},
  propertyId = P,
) =>
  h.req('post', `/properties/${propertyId}/bookings/${bookingId}/pay-from-credit`, {
    token,
    body,
    headers: key ? { 'Idempotency-Key': key } : {},
  });
const webhook = (d: { rawBody: Uint8Array; signature: string | null; eventId: string | null }) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (d.signature !== null) headers['x-razorpay-signature'] = d.signature;
  if (d.eventId !== null) headers['x-razorpay-event-id'] = d.eventId;
  return h
    .req('post', `/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`, { headers })
    .send(Buffer.from(d.rawBody).toString('utf8'));
};
const verifyMine = (token: string, paymentId: string, body: object) =>
  h.req('post', `/me/payments/${paymentId}/verify`, {
    token,
    body,
    query: { propertyId: P },
    headers: { 'Idempotency-Key': newKey(h) },
  });

/** Quote and hold a slot of `amenityId` as `token` (a resident of `unitCode`). */
async function hold(
  token: string,
  amenityId: string,
  unitCode: string,
  paymentOption: 'online' | 'account_credit' = 'online',
  slot = freshSlot(),
  headCount = 1,
) {
  const body = { amenityId, startsAt: [at(slot.day, slot.hhmm)], headCount, unitId: units[unitCode] };
  const q = await quote(token, body);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const res = await book(token, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption });
  return { res, slot, id: res.body.id as string, total: BigInt(q.body.total as string) };
}

/** Hold, order and pay at the fake gateway; answers the capture's webhook delivery (not yet sent). */
async function paidCheckout(token: string, amenityId: string, unitCode: string, slot = freshSlot(), headCount = 1) {
  const held = await hold(token, amenityId, unitCode, 'online', slot, headCount);
  expect(held.res.status, JSON.stringify(held.res.body)).toBe(201);
  const o = await order(token, held.id);
  expect(o.status, JSON.stringify(o.body)).toBe(201);
  const paid = await gw().checkout(o.body.checkout.orderId as string);
  return {
    ...held,
    paymentId: o.body.paymentId as string,
    orderId: o.body.checkout.orderId as string,
    paid,
    delivery: gw().webhook('payment.captured', paid.payment, WEBHOOK_SECRET),
  };
}

const statusOf = async (bookingId: string) =>
  (await sql<{ status: string }>(h, `SELECT status FROM bookings.booking WHERE id = $1`, [bookingId]))[0]?.status;
const decisionsOf = (bookingId: string) =>
  sql<{ payment_id: string | null; outcome: string; reason: string | null; source: string }>(
    h,
    `SELECT payment_id, outcome, reason, source FROM bookings.booking_payment WHERE booking_id = $1 ORDER BY created_at, id`,
    [bookingId],
  );
const invoicesOf = (bookingId: string) =>
  sql<{ id: string; status: string; total: string; paid: string; source: string; number: string; entity: string }>(
    h,
    `SELECT id, status, total_minor::text AS total, amount_paid_minor::text AS paid, source, number,
            collecting_entity_id AS entity
       FROM receivables.invoice WHERE booking_reference = $1 ORDER BY created_at`,
    [bookingId],
  );
const liveReservations = async (bookingId: string) =>
  Number(
    (
      await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM receivables.advance_reservation r
          WHERE r.booking_id = $1 AND r.kind = 'reserve'
            AND NOT EXISTS (SELECT 1 FROM receivables.advance_reservation x WHERE x.releases_id = r.id)`,
        [bookingId],
      )
    )[0]!.n,
  );
const reservedAtCapture = async (bookingId: string) =>
  Number(
    (
      await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM receivables.advance_reservation WHERE booking_id = $1 AND kind = 'reserve'`,
        [bookingId],
      )
    )[0]!.n,
  );
const usableOf = async (unitCode: string) =>
  BigInt(
    (
      await sql<{ n: string }>(
        h,
        `SELECT (COALESCE(sum(l.original_minor), 0)
                 - COALESCE((SELECT sum(x.amount_minor) FROM receivables.credit_application x
                              JOIN receivables.advance_credit c ON c.id = x.lot_id
                              JOIN receivables.billable_account ba ON ba.id = c.account_id WHERE ba.unit_id = $1), 0)
                 - COALESCE((SELECT sum(r.amount_minor) FROM receivables.advance_reservation r
                              JOIN receivables.billable_account ba ON ba.id = r.account_id
                             WHERE ba.unit_id = $1 AND r.kind = 'reserve'
                               AND NOT EXISTS (SELECT 1 FROM receivables.advance_reservation y WHERE y.releases_id = r.id)), 0)
                )::text AS n
           FROM receivables.advance_credit l JOIN receivables.billable_account ba ON ba.id = l.account_id
          WHERE ba.unit_id = $1
            AND NOT EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id)`,
        [units[unitCode]],
      )
    )[0]!.n,
  );
const outboxTypes = async (schema: 'bookings' | 'receivables', aggregateId: string) =>
  (
    await sql<{ type: string }>(
      h,
      `SELECT type FROM ${schema}.outbox_event WHERE aggregate_id = $1 ORDER BY occurred_at, id`,
      [aggregateId],
    )
  ).map((r) => r.type);
const unplacedOf = async (bookingId: string) =>
  (
    await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM bookings.outbox_event WHERE type = 'bookings.booking.payment-unplaced.v1' AND aggregate_id = $1
        ORDER BY occurred_at, id`,
      [bookingId],
    )
  ).map((r) => r.payload);

/** BKG-04: the tenant's stale-hold sweep, as the worker's tenant child runs it. */
const sweep = () =>
  withTenantTransaction(h.db.appPool, { tenantId: a.tenantId }, (tx) =>
    new BookingScheduledJobs({
      uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: SWEEP_KEK, ids: h.ids, clock: h.clock }),
      clock: h.clock,
      ids: h.ids,
      batchSize: 500,
    }).sweepStaleHoldBatch(a.tenantId),
  );

/** Moves the harness clock past a hold's expiry; answers how far it moved (the caller moves back). */
const pastExpiry = async (bookingId: string, extraMs = 1000) => {
  const [row] = await sql<{ e: Date }>(h, `SELECT hold_expires_at AS e FROM bookings.booking WHERE id = $1`, [
    bookingId,
  ]);
  const moved = new Date(row!.e).getTime() - h.clock.now().getTime() + extraMs;
  h.clock.advanceMs(moved);
  return moved;
};

let nextPriority = 800;
async function newHead(): Promise<string> {
  const res = await h.post(`/properties/${P}/charge-heads`, admin, {
    name: `Amenity booking ${h.ids.next().slice(-8)}`,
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
  expect((await putAmenityWrite(h, `${base}/schedule`, admin, { windows: ALL_DAYS })).status).toBe(200);
  const priced = await putAmenityWrite(h, `${base}/price-rules`, admin, price);
  expect(priced.status, JSON.stringify(priced.body)).toBe(200);
  return id;
}

let mobileSerial = 0;
async function consumerFor(unitCode: string): Promise<string> {
  const mobile = `+9198000041${String(10 + mobileSerial++).padStart(2, '0')}`;
  const name = `Slice Four Resident ${mobileSerial}`;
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
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower S' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = Array.from({ length: 16 }, (_, i) => `S-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower S,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  entityId = (
    await expectStatus(
      await h.req('post', `/properties/${P}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Slice Four Saga Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: KEY_ID, keySecret: 'SYNTH-KEY-SECRET-S4-0401', webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  head18 = await newHead();
  const price = { basis: 'per_slot', standard: '150000', deposit: '500000', chargeHeadId: head18 };
  hall = await newAmenity(price);
  approvalHall = await newAmenity(price, { mode: 'exclusive', approvalMode: 'staff_approval' });
  pavilion = await newAmenity(
    { basis: 'per_head', standard: '20000', chargeHeadId: head18 },
    { mode: 'shared', capacity: 3 },
  );
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('ADR-0006 steps 3 to 5: pay within the hold', () => {
  it('BKG-04 / AMN-04 / OQ-212: a capture posts the payment with its lot reserved; Bookings confirms; Receivables posts the booking invoice from the snapshot, paid from the reserved lot, and releases the reservation (BR-MNY-04)', async () => {
    const tok = await consumerFor('S-1');
    const c = await paidCheckout(tok, hall, 'S-1');
    expect((await webhook(c.delivery)).status).toBe(200);
    // Saga step 3: the payment is posted with no invoices; its whole lot is reserved for the booking, never ordinary credit.
    const [payment] = await sql<{ state: string }>(h, `SELECT state FROM receivables.payment WHERE id = $1`, [
      c.paymentId,
    ]);
    expect(payment?.state).toBe('success');
    expect(await liveReservations(c.id)).toBe(1);
    expect(await usableOf('S-1')).toBe(0n);
    const succeeded = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM receivables.outbox_event WHERE type = 'receivables.payment.succeeded.v1' AND aggregate_id = $1`,
      [c.paymentId],
    );
    expect(succeeded[0]?.payload).toMatchObject({ purpose: 'booking', bookingId: c.id, realisation: 'final' });
    expect(await outboxTypes('receivables', (await reservationIdOf(c.id))!)).toEqual([
      'receivables.booking-credit.reserved.v1',
    ]);

    const saga = sagaConsumers(h);
    await saga.drain();
    expect(await statusOf(c.id)).toBe('confirmed');
    expect(await decisionsOf(c.id)).toEqual([
      { payment_id: c.paymentId, outcome: 'confirmed', reason: null, source: 'online' },
    ]);
    const invoices = await invoicesOf(c.id);
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({
      status: 'paid',
      total: '677000',
      paid: '677000',
      source: 'booking',
      entity: entityId,
    });
    const lines = await sql<{ kind: string; description: string; tax_rate_bp: number; amount: string; tax: string }>(
      h,
      `SELECT kind, description, tax_rate_bp, amount_minor::text AS amount, tax_minor::text AS tax
         FROM receivables.invoice_line WHERE invoice_id = $1 ORDER BY position`,
      [invoices[0]!.id],
    );
    expect(lines).toEqual([
      { kind: 'charge', description: expect.any(String), tax_rate_bp: 1800, amount: '150000', tax: '27000' },
      { kind: 'charge', description: 'Refundable security deposit', tax_rate_bp: 0, amount: '500000', tax: '0' },
    ]);
    expect(await liveReservations(c.id)).toBe(0);
    expect(await usableOf('S-1')).toBe(0n);
    // The invoice view keeps its released enum (OQ-260 proposed): a booking invoice reads as ad_hoc.
    const view = await h.get(`/properties/${P}/invoices/${invoices[0]!.id}`, admin);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body).toMatchObject({ status: 'paid', source: 'ad_hoc' });
    // ADR-0006: a second drain (redelivery of every event) changes nothing.
    await saga.drain({ shuffle: true });
    expect(await invoicesOf(c.id)).toHaveLength(1);
    expect(await decisionsOf(c.id)).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'paid within the hold');
  });

  it('BKG-07: on a staff-approval amenity the payment moves the hold to pending approval with its lot still reserved; the approval posts the invoice', async () => {
    const tok = await consumerFor('S-2');
    const c = await paidCheckout(tok, approvalHall, 'S-2');
    expect((await webhook(c.delivery)).status).toBe(200);
    const saga = sagaConsumers(h);
    await saga.drain();
    expect(await statusOf(c.id)).toBe('pending_approval');
    expect(await invoicesOf(c.id)).toEqual([]);
    expect(await liveReservations(c.id)).toBe(1);
    const read = await h.get(`/properties/${P}/bookings/${c.id}`, admin);
    const approved = await h.post(`/properties/${P}/bookings/${c.id}/approve`, admin, { version: read.body.version });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await saga.drain();
    expect(await invoicesOf(c.id)).toEqual([expect.objectContaining({ status: 'paid', total: '677000' })]);
    expect(await liveReservations(c.id)).toBe(0);
    await expectMoneyIdentities(h, a.tenantId, 'approval');
  });
});

async function reservationIdOf(bookingId: string): Promise<string | undefined> {
  return (
    await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.advance_reservation WHERE booking_id = $1 AND kind = 'reserve' ORDER BY created_at LIMIT 1`,
      [bookingId],
    )
  )[0]?.id;
}

describe('BR-BKG-03 / OQ-09 / OQ-216 a payment after the hold expired', () => {
  it('BR-BKG-03 / OQ-09: the hold expired (swept), the slot still free, before the start, the amount equal: confirmed late', async () => {
    const tok = await consumerFor('S-3');
    const c = await paidCheckout(tok, hall, 'S-3');
    const moved = await pastExpiry(c.id);
    try {
      await sweep();
      expect(await statusOf(c.id)).toBe('expired');
      expect((await webhook(c.delivery)).status).toBe(200);
      await sagaConsumers(h).drain();
      expect(await statusOf(c.id)).toBe('confirmed');
      expect(await invoicesOf(c.id)).toEqual([expect.objectContaining({ status: 'paid' })]);
    } finally {
      h.clock.advanceMs(-moved);
    }
    await expectMoneyIdentities(h, a.tenantId, 'late, slot free');
  });

  it('BR-BKG-03: the slot was taken after expiry: the payment is unplaced, the money stays as ordinary credit and the payer is told; the booking stays expired', async () => {
    const tok = await consumerFor('S-4');
    const other = await consumerFor('S-5');
    const c = await paidCheckout(tok, hall, 'S-4');
    const moved = await pastExpiry(c.id);
    try {
      const taken = await hold(other, hall, 'S-5', 'online', c.slot);
      expect(taken.res.status, JSON.stringify(taken.res.body)).toBe(201);
      expect(await statusOf(c.id)).toBe('expired');
      expect((await webhook(c.delivery)).status).toBe(200);
      const saga = sagaConsumers(h);
      await saga.drain();
      expect(await statusOf(c.id)).toBe('expired');
      expect(await decisionsOf(c.id)).toEqual([
        { payment_id: c.paymentId, outcome: 'unplaced', reason: 'slot_taken', source: 'online' },
      ]);
      expect(await unplacedOf(c.id)).toEqual([
        expect.objectContaining({ paymentId: c.paymentId, outcome: 'slot_taken', bookingStatus: 'expired' }),
      ]);
      expect(await invoicesOf(c.id)).toEqual([]);
      expect(await liveReservations(c.id)).toBe(0);
      expect(await usableOf('S-4')).toBe(677_000n);
      expect(saga.probe.notices).toEqual([expect.objectContaining({ templateKey: 'booking.payment_unplaced' })]);
      expect(saga.probe.counts.map((x) => x.metric)).toContain('booking_payment_unplaced');
    } finally {
      h.clock.advanceMs(-moved);
    }
    await expectMoneyIdentities(h, a.tenantId, 'late, slot taken');
  });
});

describe('OQ-142 / OQ-216 a second capture on one booking order', () => {
  it('OQ-142: the second capture is its own payment flagged for review; Bookings leaves it unplaced (capture_review) and its money is ordinary credit', async () => {
    const tok = await consumerFor('S-6');
    const c = await paidCheckout(tok, hall, 'S-6');
    expect((await webhook(c.delivery)).status).toBe(200);
    const second = await gw().checkout(c.orderId);
    expect((await webhook(gw().webhook('payment.captured', second.payment, WEBHOOK_SECRET))).status).toBe(200);
    await sagaConsumers(h).drain();
    expect(await statusOf(c.id)).toBe('confirmed');
    const decided = await decisionsOf(c.id);
    expect(decided.map((d) => [d.outcome, d.reason])).toEqual([
      ['confirmed', null],
      ['unplaced', 'capture_review'],
    ]);
    expect(await invoicesOf(c.id)).toHaveLength(1);
    expect(await liveReservations(c.id)).toBe(0);
    expect(await usableOf('S-6')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'second capture');
  });
});

describe('OQ-217 compensation: the payment of a booking reversed (ADR-0006 step 6)', () => {
  async function reverse(paymentId: string) {
    const acc = await freshToken(h, a.accountant);
    const req = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests`, {
      token: acc,
      body: { reason: 'Synthetic chargeback' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    const requestId = (req.body.reversalRequests as { id: string; version: number }[])[0]!;
    const ok = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests/${requestId.id}/approve`, {
      token: admin,
      body: { version: requestId.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  }

  it('OQ-217: a confirmed booking stays confirmed, is flagged payment reversed and staff are alerted; its invoice reopens through the I5 reversal', async () => {
    const tok = await consumerFor('S-7');
    const c = await paidCheckout(tok, hall, 'S-7');
    expect((await webhook(c.delivery)).status).toBe(200);
    const saga = sagaConsumers(h);
    await saga.drain();
    expect(await statusOf(c.id)).toBe('confirmed');
    await reverse(c.paymentId);
    await saga.drain();
    expect(await statusOf(c.id)).toBe('confirmed');
    const [flag] = await sql<{ at: Date | null }>(
      h,
      `SELECT payment_reversed_at AS at FROM bookings.booking WHERE id = $1`,
      [c.id],
    );
    expect(flag?.at).not.toBeNull();
    expect(saga.probe.alerts.map((x) => x.name)).toContain('booking_payment_reversed');
    expect(await invoicesOf(c.id)).toEqual([expect.objectContaining({ status: 'posted', paid: '0' })]);
    await expectMoneyIdentities(h, a.tenantId, 'reversal of a confirmed booking');
  });

  it('OQ-217 / OQ-224: a pending booking whose payment is reversed is cancelled by the system with refund 0; nothing is invoiced', async () => {
    const tok = await consumerFor('S-8');
    const c = await paidCheckout(tok, approvalHall, 'S-8');
    expect((await webhook(c.delivery)).status).toBe(200);
    const saga = sagaConsumers(h);
    await saga.drain();
    expect(await statusOf(c.id)).toBe('pending_approval');
    await reverse(c.paymentId);
    await saga.drain();
    expect(await statusOf(c.id)).toBe('cancelled');
    const [cancel] = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM bookings.outbox_event WHERE type = 'bookings.booking.cancelled.v1' AND aggregate_id = $1`,
      [c.id],
    );
    expect(cancel?.payload).toMatchObject({
      cancelInitiator: null,
      refundMinor: '0',
      systemReason: 'payment_reversed',
    });
    expect(await invoicesOf(c.id)).toEqual([]);
    expect(await liveReservations(c.id)).toBe(0);
    await expectMoneyIdentities(h, a.tenantId, 'reversal of a pending booking');
  });
});

describe('OQ-213 / OQ-236 POST .../bookings/{bookingId}/pay-from-credit', () => {
  /** A unit whose account holds `minor` of ordinary credit: a late payment whose slot was taken leaves it there. */
  async function creditedResident(unitCode: string, otherUnit: string): Promise<string> {
    const tok = await consumerFor(unitCode);
    const other = await consumerFor(otherUnit);
    const c = await paidCheckout(tok, hall, unitCode);
    const moved = await pastExpiry(c.id);
    try {
      expect((await hold(other, hall, otherUnit, 'online', c.slot)).res.status).toBe(201);
      expect((await webhook(c.delivery)).status).toBe(200);
      await sagaConsumers(h).drain();
    } finally {
      h.clock.advanceMs(-moved);
    }
    expect(await usableOf(unitCode)).toBe(677_000n);
    return tok;
  }

  it('OQ-213: a held account-credit booking is paid from the credit: reserved, confirmed, invoiced and settled from it (BR-MNY-04)', async () => {
    const tok = await creditedResident('S-9', 'S-10');
    const held = await hold(tok, hall, 'S-9', 'account_credit');
    expect(held.res.status, JSON.stringify(held.res.body)).toBe(201);
    expect(held.res.body).toMatchObject({ status: 'held', paymentOption: 'account_credit' });
    const paid = await payFromCredit(tok, held.id);
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expectDocumented('payBookingFromCredit', paid, 'paid from credit');
    expect(paid.body).toMatchObject({ id: held.id, status: 'confirmed', paymentOption: 'account_credit' });
    expect(await usableOf('S-9')).toBe(0n);
    expect(await decisionsOf(held.id)).toEqual([
      { payment_id: null, outcome: 'confirmed', reason: null, source: 'account_credit' },
    ]);
    await sagaConsumers(h).drain();
    expect(await invoicesOf(held.id)).toEqual([expect.objectContaining({ status: 'paid', total: '677000' })]);
    expect(await liveReservations(held.id)).toBe(0);
    expect(await usableOf('S-9')).toBe(0n);
    await expectMoneyIdentities(h, a.tenantId, 'paid from credit');
  });

  it('OQ-213: credit that does not cover the total is 422 INSUFFICIENT_CREDIT; nothing is reserved and the booking stays held', async () => {
    const tok = await consumerFor('S-11');
    const held = await hold(tok, hall, 'S-11', 'account_credit');
    const r = await payFromCredit(tok, held.id);
    expect([r.status, r.body.error?.code]).toEqual([422, 'INSUFFICIENT_CREDIT']);
    expectDocumented('payBookingFromCredit', r, 'insufficient');
    expect(await reservedAtCapture(held.id)).toBe(0);
    expect(await statusOf(held.id)).toBe('held');
  });

  it('BKG-04: an online hold is 409 INVALID_STATE; a lapsed hold 409 HOLD_EXPIRED; a body field is 400', async () => {
    const tok = await consumerFor('S-12');
    const online = await hold(tok, hall, 'S-12');
    const r = await payFromCredit(tok, online.id);
    expect([r.status, r.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    const credit = await hold(tok, hall, 'S-12', 'account_credit');
    const bad = await payFromCredit(tok, credit.id, newKey(h), { amount: '1' });
    expect(bad.status).toBe(400);
    const moved = await pastExpiry(credit.id);
    try {
      const late = await payFromCredit(tok, credit.id);
      expect([late.status, late.body.error?.code]).toEqual([409, 'HOLD_EXPIRED']);
    } finally {
      h.clock.advanceMs(-moved);
    }
  });

  it('BR-ACC-01 / NFR-08: staff 403; another resident, another property and another tenant 404 with exactly one denial row each; no key 400', async () => {
    const tok = await consumerFor('S-13');
    const held = await hold(tok, hall, 'S-13', 'account_credit');
    const staff = await payFromCredit(admin, held.id);
    expect([staff.status, staff.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    const before = Number((await denialRows(h, held.id))[0]!.n);
    const neighbour = await consumerFor('S-14');
    const n = await payFromCredit(neighbour, held.id);
    expect(n.status).toBe(404);
    expect(Number((await denialRows(h, held.id))[0]!.n)).toBe(before + 1);
    // F16 (A7): another property and another tenant are 404 with exactly one denial row each (was 403 or 404).
    const otherProperty = await payFromCredit(tok, held.id, newKey(h), {}, a.p2);
    expect(otherProperty.status).toBe(404);
    expect(Number((await denialRows(h, held.id))[0]!.n)).toBe(before + 2);
    const otherTenant = await payFromCredit(await freshToken(h, b.consumer), held.id, newKey(h), {}, b.p1);
    expect(otherTenant.status).toBe(404);
    expect(Number((await denialRows(h, held.id))[0]!.n)).toBe(before + 3);
    const noKey = await payFromCredit(tok, held.id, null);
    expect(noKey.status).toBe(400);
    expect(await statusOf(held.id)).toBe('held');
  });

  it('ADR-0007: the same key answers the first answer; another request with it is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const tok = await creditedResident('S-15', 'S-16');
    const held = await hold(tok, hall, 'S-15', 'account_credit');
    const key = newKey(h);
    const first = await payFromCredit(tok, held.id, key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const again = await payFromCredit(tok, held.id, key);
    expect([again.status, again.body.id]).toEqual([200, held.id]);
    const other = await hold(tok, hall, 'S-15', 'account_credit');
    const reused = await payFromCredit(tok, other.id, key);
    expect([reused.status, reused.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    await expectMoneyIdentities(h, a.tenantId, 'credit replay');
  });
});

describe('@concurrency the mandatory harness of the plan (BR-BKG-01, BR-BKG-02, BR-BKG-03, BR-PAY-02, OQ-212)', () => {
  it('@concurrency BR-BKG-03: 50 runs of capture webhook, verify and the stale-hold sweep at the hold boundary (±50 ms): each booking confirmed once or credited once, never both, never neither; at most one invoice', async () => {
    const tok = await consumerFor('S-1');
    for (let run = 0; run < 50; run += 1) {
      const c = await paidCheckout(tok, hall, 'S-1');
      const offset = (run % 5) * 25 - 50; // -50, -25, 0, 25, 50 ms around the expiry instant
      const moved = await pastExpiry(c.id, offset);
      try {
        const saga = sagaConsumers(h);
        await Promise.all([
          webhook(c.delivery),
          verifyMine(tok, c.paymentId, { gatewayPaymentId: c.paid.payment.paymentId, signature: c.paid.signature }),
          sweep(),
          saga.drain(),
        ]);
        await saga.drain();
      } finally {
        h.clock.advanceMs(-moved);
      }
      const decided = await decisionsOf(c.id);
      expect(decided, `run ${run}`).toHaveLength(1);
      const status = await statusOf(c.id);
      const invoices = await invoicesOf(c.id);
      expect(invoices.length, `run ${run}`).toBeLessThanOrEqual(1);
      if (decided[0]!.outcome === 'confirmed') {
        expect(status, `run ${run}`).toBe('confirmed');
        expect(invoices, `run ${run}`).toHaveLength(1);
      } else {
        expect(status, `run ${run}`).toBe('expired');
        expect(invoices, `run ${run}`).toHaveLength(0);
      }
      expect(await liveReservations(c.id), `run ${run}`).toBe(0);
    }
    await expectMoneyIdentities(h, a.tenantId, 'hold expiry vs payment');
  }, 900_000);

  it('@concurrency BR-BKG-03: after expiry a late capture races 20 parallel holds of another resident: exactly one of a late confirmation or one new hold; the loser money is credit', async () => {
    const tok = await consumerFor('S-2');
    const other = await consumerFor('S-3');
    const c = await paidCheckout(tok, hall, 'S-2');
    const moved = await pastExpiry(c.id);
    try {
      const body = { amenityId: hall, startsAt: [at(c.slot.day, c.slot.hhmm)], headCount: 1, unitId: units['S-3'] };
      const q = await quote(other, body);
      const saga = sagaConsumers(h);
      const [, ...holds] = await Promise.all([
        (async () => {
          await webhook(c.delivery);
          await saga.drain();
        })(),
        ...Array.from({ length: 20 }, () =>
          book(other, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' }),
        ),
      ]);
      await saga.drain();
      const won = holds.filter((r) => r.status === 201).length;
      const late = (await statusOf(c.id)) === 'confirmed';
      expect(won + (late ? 1 : 0)).toBe(1);
      for (const r of holds.filter((x) => x.status !== 201)) expect(r.body.error?.code).toBe('BOOKING_SLOT_TAKEN');
      if (!late) expect((await decisionsOf(c.id))[0]).toMatchObject({ outcome: 'unplaced', reason: 'slot_taken' });
    } finally {
      h.clock.advanceMs(-moved);
    }
    await expectMoneyIdentities(h, a.tenantId, 'late payment vs new holds');
  }, 300_000);

  it('@concurrency BR-PAY-02: 20 duplicate webhooks plus a verify for one order give one payment and one confirmation; a second capture is credit', async () => {
    const tok = await consumerFor('S-4');
    const c = await paidCheckout(tok, hall, 'S-4');
    const saga = sagaConsumers(h);
    await Promise.all([
      ...Array.from({ length: 20 }, () => webhook(c.delivery)),
      verifyMine(tok, c.paymentId, { gatewayPaymentId: c.paid.payment.paymentId, signature: c.paid.signature }),
      saga.drain(),
    ]);
    await saga.drain();
    const payments = await sql<{ id: string }>(
      h,
      `SELECT id FROM receivables.payment WHERE booking_reference = $1 AND state = 'success'`,
      [c.id],
    );
    expect(payments).toHaveLength(1);
    expect(await decisionsOf(c.id)).toEqual([expect.objectContaining({ outcome: 'confirmed' })]);
    expect(await invoicesOf(c.id)).toHaveLength(1);
    const second = await gw().checkout(c.orderId);
    await webhook(gw().webhook('payment.captured', second.payment, WEBHOOK_SECRET));
    await saga.drain();
    expect((await decisionsOf(c.id)).map((d) => d.outcome)).toEqual(['confirmed', 'unplaced']);
    expect(await invoicesOf(c.id)).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'parallel captures');
  }, 300_000);

  it('@concurrency BR-BKG-02: late payments on a shared amenity never exceed its capacity', async () => {
    const slot = freshSlot();
    const residents: string[] = [];
    // The member invitations are drained one resident at a time (the drain is not itself concurrent-safe).
    for (const u of ['S-5', 'S-6', 'S-7']) residents.push(await consumerFor(u));
    // Three holds of one place fill the pavilion (capacity 3); all three are paid late.
    const checkouts = [];
    for (const [i, tok] of residents.entries())
      checkouts.push(await paidCheckout(tok, pavilion, ['S-5', 'S-6', 'S-7'][i]!, slot, 1));
    const moved = await pastExpiry(checkouts[2]!.id);
    try {
      await sweep();
      // Another resident takes two of the three places after the holds lapsed.
      const taker = await consumerFor('S-9');
      const taken = await hold(taker, pavilion, 'S-9', 'online', slot, 2);
      expect(taken.res.status, JSON.stringify(taken.res.body)).toBe(201);
      const saga = sagaConsumers(h);
      await Promise.all(checkouts.map((c) => webhook(c.delivery)));
      await Promise.all([saga.drain(), saga.drain()]);
      await saga.drain();
      const confirmed = (await Promise.all(checkouts.map((c) => statusOf(c.id)))).filter((s) => s === 'confirmed');
      expect(confirmed).toHaveLength(1);
      const outcomes = (await Promise.all(checkouts.map((c) => decisionsOf(c.id)))).flat().map((d) => d.reason);
      expect(outcomes.filter((r) => r === 'capacity_full')).toHaveLength(2);
    } finally {
      h.clock.advanceMs(-moved);
    }
    await expectMoneyIdentities(h, a.tenantId, 'shared capacity');
  }, 300_000);

  it('@concurrency OQ-212 / BR-BIL-05: an ad-hoc invoice posted while a booking payment is reserved never takes the reserved lot', async () => {
    const tok = await consumerFor('S-10');
    const c = await paidCheckout(tok, hall, 'S-10');
    expect((await webhook(c.delivery)).status).toBe(200);
    const saga = sagaConsumers(h);
    const [posted] = await Promise.all([postInvoice(h, admin, P, unitBody(units['S-10']!, [LINE])), saga.drain()]);
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    await saga.drain();
    const adHoc = await sql<{ paid: string }>(
      h,
      `SELECT amount_paid_minor::text AS paid FROM receivables.invoice WHERE id = $1`,
      [posted.body.id],
    );
    expect(adHoc[0]?.paid).toBe('0');
    expect(await invoicesOf(c.id)).toEqual([expect.objectContaining({ status: 'paid', paid: '677000' })]);
    await expectMoneyIdentities(h, a.tenantId, 'reserved lot vs ad-hoc invoice');
  }, 300_000);
});

describe('@isolation NFR-08 the saga consumers act only in the event tenant', () => {
  it('@isolation OQ-216: a payment event of tenant B naming a booking of tenant A finds nothing (booking_not_found) and changes no booking of A', async () => {
    const tok = await consumerFor('S-11');
    const held = await hold(tok, hall, 'S-11');
    const saga = sagaConsumers(h);
    const outcome = await saga.decider.paymentSucceeded({
      eventId: h.ids.next(),
      tenantId: b.tenantId,
      propertyId: b.p1,
      payload: {
        paymentId: h.ids.next(),
        accountId: h.ids.next(),
        amountMinor: '677000',
        realisation: 'final',
        purpose: 'booking',
        bookingId: held.id,
      },
    });
    expect(outcome).toBe('unplaced');
    expect(await statusOf(held.id)).toBe('held');
    const decided = await sql<{ tenant_id: string; reason: string }>(
      h,
      `SELECT tenant_id, reason FROM bookings.booking_payment WHERE booking_id = $1`,
      [held.id],
    );
    expect(decided).toEqual([{ tenant_id: b.tenantId, reason: 'booking_not_found' }]);
    const settled = await saga.settlement.handle({
      eventId: h.ids.next(),
      eventType: 'bookings.booking.cancelled.v1',
      tenantId: b.tenantId,
      propertyId: b.p1,
      payload: { bookingId: held.id },
    });
    expect(settled).toBe('ignored');
  });
});
