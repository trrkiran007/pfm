import { randomBytes } from 'node:crypto';
import { BookingScheduledJobs } from '@propsquare/application-bookings';
import { TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import type { FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import { withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { denialRows } from './support/receivables-s3';
import { refundConsumers } from './support/refunds';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { expectMoneyIdentities, sagaConsumers } from './support/saga';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 5 over HTTP and PostgreSQL (BR-BKG-05, BKG-07, BKG-08, BKG-10, AMN-08, AMN-09, OQ-54, OQ-56, OQ-209, OQ-210, OQ-212,
 * OQ-217, OQ-222, BR-BIL-05, BR-BIL-08, BR-MNY-04, BR-ACC-01, NFR-08). Refunds as credit end to end with the fake gateway and the
 * saga and refund consumers driven as the worker drives them: a paid booking cancelled in each tier refunds exactly its preview,
 * credited to the account as a `booking_refund` lot referring to the paid booking invoice (never cancelled); a property
 * cancellation, a rejection, a closure and the pending-at-start sweep refund 100%; money still only reserved is released as
 * ordinary credit with no lot on top; a reversed payment caps the free credit and the refund settles the reopened invoice first;
 * duplicate and reordered refund events give one lot; the cancellation preview's permissions and isolation; a refund credit
 * racing an invoice posting never double-spends (`@concurrency`). BR-MNY-04 after every scenario. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let credentialId: string;
/** Exclusive, per slot 1,500.00 + 18 per cent, deposit 5,000.00 (total 6,770.00), auto-confirm, open all day, tiered policy. */
let tierHall: string;
/** The same charge, default policy, open all day. */
let hall: string;
/** The same charge on a staff-approval amenity. */
let approvalHall: string;
const units: Record<string, string> = {};
const KEY_ID = 'rzp_test_SYNTHS50501';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S5-0501';
const SWEEP_KEK = randomBytes(32);
const HOUR = 3_600_000;
const MINUTE = 60_000;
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
let daySerial = 0;
/** A distinct slot 3 to 26 days ahead (always the 100% tier). */
const farSlot = () => slotAhead(72 + 24 * daySerial++ + (daySerial % 7));

const gw = () => h.built.paymentGateway as unknown as FakePaymentGateway;
const quote = (token: string, body: object) => h.req('post', `/properties/${P}/bookings/quote`, { token, body });
const book = (token: string, body: object, key: string = newKey(h)) =>
  h.req('post', `/properties/${P}/bookings`, { token, body, headers: { 'Idempotency-Key': key } });
const order = (token: string, bookingId: string) =>
  h.req('post', `/properties/${P}/bookings/${bookingId}/payment-order`, {
    token,
    body: {},
    headers: { 'Idempotency-Key': newKey(h) },
  });
const webhook = (d: { rawBody: Uint8Array; signature: string | null; eventId: string | null }) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (d.signature !== null) headers['x-razorpay-signature'] = d.signature;
  if (d.eventId !== null) headers['x-razorpay-event-id'] = d.eventId;
  return h
    .req('post', `/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`, { headers })
    .send(Buffer.from(d.rawBody).toString('utf8'));
};
const preview = (token: string, bookingId: string, query: Record<string, string> = {}, propertyId = P) =>
  h.req('get', `/properties/${propertyId}/bookings/${bookingId}/cancellation-preview`, { token, query });
const cancel = (token: string, bookingId: string, body: object) =>
  h.req('post', `/properties/${P}/bookings/${bookingId}/cancel`, {
    token,
    body,
    headers: { 'Idempotency-Key': newKey(h) },
  });
const versionOf = async (bookingId: string) =>
  (await sql<{ version: number }>(h, `SELECT version FROM bookings.booking WHERE id = $1`, [bookingId]))[0]!.version;
const statusOf = async (bookingId: string) =>
  (await sql<{ status: string }>(h, `SELECT status FROM bookings.booking WHERE id = $1`, [bookingId]))[0]?.status;

/** Quote, hold, order and pay at the fake gateway, then deliver the capture and drain the saga (confirmed or pending). */
async function paidBooking(token: string, amenityId: string, unitCode: string, startsAt: string) {
  const body = { amenityId, startsAt: [startsAt], headCount: 1, unitId: units[unitCode] };
  const q = await quote(token, body);
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const res = await book(token, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const o = await order(token, id);
  expect(o.status, JSON.stringify(o.body)).toBe(201);
  const paid = await gw().checkout(o.body.checkout.orderId as string);
  expect((await webhook(gw().webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).status).toBe(200);
  await sagaConsumers(h).drain();
  return { id, paymentId: o.body.paymentId as string, memberId: res.body.memberId as string };
}

const invoiceOf = async (bookingId: string) =>
  (
    await sql<{ id: string; status: string; total: string; paid: string }>(
      h,
      `SELECT id, status, total_minor::text AS total, amount_paid_minor::text AS paid FROM receivables.invoice
        WHERE booking_reference = $1 ORDER BY created_at`,
      [bookingId],
    )
  )[0];
const refundLots = (invoiceId: string) =>
  sql<{ id: string; original: string }>(
    h,
    `SELECT id, original_minor::text AS original FROM receivables.advance_credit
      WHERE origin = 'booking_refund' AND ref_id = $1`,
    [invoiceId],
  );
const refundLotsOfBooking = async (bookingId: string) =>
  Number(
    (
      await sql<{ n: string }>(
        h,
        `SELECT count(*)::text AS n FROM receivables.advance_credit c
           JOIN receivables.invoice i ON i.id = c.ref_id
          WHERE c.origin = 'booking_refund' AND i.booking_reference = $1`,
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
const refundDueOf = async (bookingId: string) =>
  (
    await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM bookings.outbox_event WHERE type = 'bookings.booking.refund-due.v1' AND aggregate_id = $1`,
      [bookingId],
    )
  ).map((r) => r.payload);

/** Drains the saga, the refund consumers and the saga again (a release of a reservation follows the cancelled event). */
async function drainAll(r = refundConsumers(h)) {
  const saga = sagaConsumers(h);
  await saga.drain();
  const first = await r.deliverRefunds();
  await saga.drain();
  await r.deliverRefunds();
  await r.deliverCredited();
  return { r, first };
}

let nextPriority = 900;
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
  expect((await putAmenityWrite(h, `${base}/schedule`, admin, { windows: ALL_DAY })).status).toBe(200);
  const priced = await putAmenityWrite(h, `${base}/price-rules`, admin, price);
  expect(priced.status, JSON.stringify(priced.body)).toBe(200);
  return id;
}

let mobileSerial = 0;
async function consumerFor(unitCode: string): Promise<string> {
  const mobile = `+9198000051${String(10 + mobileSerial++).padStart(2, '0')}`;
  const name = `Slice Five Resident ${mobileSerial}`;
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
  await node(h, P, admin, { name: 'Tower R' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = Array.from({ length: 24 }, (_, i) => `R-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower R,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entityId = (
    await expectStatus(
      await h.req('post', `/properties/${P}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Slice Five Refund Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: KEY_ID, keySecret: 'SYNTH-KEY-SECRET-S5-0501', webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  const head18 = await newHead();
  const price = { basis: 'per_slot', standard: '150000', deposit: '500000', chargeHeadId: head18 };
  tierHall = await newAmenity(price);
  const policy = await putAmenityWrite(h, `/properties/${P}/amenities/${tierHall}/cancellation-policy`, admin, {
    tiers: TIERS,
  });
  expect(policy.status, JSON.stringify(policy.body)).toBe(200);
  hall = await newAmenity(price);
  approvalHall = await newAmenity(price, { mode: 'exclusive', approvalMode: 'staff_approval' });
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('BR-BKG-05 / OQ-56 / OQ-210 a paid booking cancelled in each tier is credited exactly its preview', () => {
  it.each([
    [72, 'R-1', 100, '150000', '27000', '677000'],
    [36, 'R-2', 50, '75000', '13500', '588500'],
    [12, 'R-3', 25, '37500', '6750', '544250'],
    [3, 'R-4', 0, '0', '0', '500000'],
  ] as const)(
    'BR-BKG-05: cancelling %s hours ahead (%s): the preview, the recorded refund and the booking_refund credit are equal; the invoice stays paid',
    async (hours, unitCode, percent, fee, tax, total) => {
      const tok = await consumerFor(unitCode);
      const c = await paidBooking(tok, tierHall, unitCode, slotAhead(hours));
      expect(await statusOf(c.id)).toBe('confirmed');
      const before = await usableOf(unitCode);
      const p = await preview(tok, c.id);
      expect(p.status, JSON.stringify(p.body)).toBe(200);
      expect(p.body).toMatchObject({
        bookingId: c.id,
        initiator: 'consumer',
        basis: 'tier',
        percent,
        fee,
        tax,
        deposit: '500000',
        total,
        currency: 'INR',
      });
      const res = await cancel(tok, c.id, { version: await versionOf(c.id) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({
        status: 'cancelled',
        refund: total,
        refundSplit: { fee, tax, deposit: '500000' },
      });
      expect(await refundDueOf(c.id)).toEqual([
        expect.objectContaining({ refundMinor: total, initiator: 'consumer', status: 'cancelled' }),
      ]);
      const { r } = await drainAll();
      const invoice = (await invoiceOf(c.id))!;
      expect(invoice).toMatchObject({ status: 'paid', total: '677000', paid: '677000' });
      expect((await refundLots(invoice.id)).map((l) => l.original)).toEqual([total]);
      expect(await usableOf(unitCode)).toBe(before + BigInt(total));
      expect(r.notices).toContainEqual(
        expect.objectContaining({ templateKey: 'booking.refund_credited', memberId: c.memberId }),
      );
      const read = await h.get(`/properties/${P}/bookings/${c.id}`, tok);
      expect(read.body).toMatchObject({ refund: total, refundSplit: { fee, tax, deposit: '500000' } });
      await expectMoneyIdentities(h, a.tenantId, `tier ${percent}`);
    },
    300_000,
  );
});

describe('OQ-54 / BKG-07 / AMN-09 / OQ-222 the 100% refunds', () => {
  it('OQ-54: staff cancelling on behalf of the property (reason required) refund 100% even in the 0% tier; a consumer may not ask for it (403)', async () => {
    const tok = await consumerFor('R-5');
    const c = await paidBooking(tok, tierHall, 'R-5', slotAhead(4));
    const forbidden = await cancel(tok, c.id, { version: await versionOf(c.id), reason: 'x', propertyInitiated: true });
    expect([forbidden.status, forbidden.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    const noReason = await cancel(admin, c.id, { version: await versionOf(c.id), propertyInitiated: true });
    expect(noReason.status).toBe(400);
    const p = await preview(admin, c.id, { propertyInitiated: 'true' });
    expect(p.body).toMatchObject({ initiator: 'property', basis: 'full', total: '677000' });
    const res = await cancel(admin, c.id, {
      version: await versionOf(c.id),
      reason: 'Hall flooded',
      propertyInitiated: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ cancelInitiator: 'property', refund: '677000' });
    await drainAll();
    const invoice = (await invoiceOf(c.id))!;
    expect((await refundLots(invoice.id)).map((l) => l.original)).toEqual(['677000']);
    expect(await usableOf('R-5')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'property cancellation');
  });

  it('BKG-07 / OQ-212: rejecting a paid pending booking refunds 100%: its reservation is released as ordinary credit, no invoice and no refund lot', async () => {
    const tok = await consumerFor('R-6');
    const c = await paidBooking(tok, approvalHall, 'R-6', farSlot());
    expect(await statusOf(c.id)).toBe('pending_approval');
    expect(await usableOf('R-6')).toBe(0n);
    const res = await h.post(`/properties/${P}/bookings/${c.id}/reject`, admin, {
      version: await versionOf(c.id),
      reason: 'Society event',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'rejected', refund: '677000' });
    expect(await refundDueOf(c.id)).toEqual([expect.objectContaining({ initiator: 'staff', refundMinor: '677000' })]);
    await drainAll();
    expect(await invoiceOf(c.id)).toBeUndefined();
    expect(await refundLotsOfBooking(c.id)).toBe(0);
    expect(await usableOf('R-6')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'rejection');
  });

  it('AMN-09: a maintenance closure over a paid confirmed booking credits 100% (fee, tax and deposit)', async () => {
    const tok = await consumerFor('R-7');
    const startsAt = farSlot();
    const c = await paidBooking(tok, hall, 'R-7', startsAt);
    const closed = await h.req('post', `/properties/${P}/amenities/${hall}/closures`, {
      token: admin,
      body: {
        startsAt: new Date(new Date(startsAt).getTime() - HOUR).toISOString(),
        endsAt: new Date(new Date(startsAt).getTime() + 2 * HOUR).toISOString(),
        reason: 'Repairs',
      },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(closed.status, JSON.stringify(closed.body)).toBe(201);
    expect(closed.body.cancelledBookingIds).toEqual([c.id]);
    expect(await refundDueOf(c.id)).toEqual([
      expect.objectContaining({ initiator: 'property', refundMinor: '677000' }),
    ]);
    await drainAll();
    const invoice = (await invoiceOf(c.id))!;
    expect((await refundLots(invoice.id)).map((l) => l.original)).toEqual(['677000']);
    expect(await usableOf('R-7')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'closure');
  });

  it('OQ-222: a paid booking still pending approval at its start is rejected by the sweep (simulated clock) with a full refund as credit and a notice', async () => {
    const tok = await consumerFor('R-8');
    const startsAt = farSlot();
    const c = await paidBooking(tok, approvalHall, 'R-8', startsAt);
    const sweepAt = (at: Date) =>
      withTenantTransaction(h.db.appPool, { tenantId: a.tenantId }, (tx) =>
        new BookingScheduledJobs({
          uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: SWEEP_KEK, ids: h.ids, clock: { now: () => at } }),
          clock: { now: () => at },
          ids: h.ids,
          batchSize: 500,
        }).rejectUndecidedAtStartBatch(a.tenantId),
      );
    await sweepAt(new Date(new Date(startsAt).getTime() - 1000));
    expect(await statusOf(c.id)).toBe('pending_approval');
    await sweepAt(new Date(startsAt));
    expect(await statusOf(c.id)).toBe('rejected');
    const [row] = await sql<{ reason: string; initiator: string | null; refund: string }>(
      h,
      `SELECT decision_reason AS reason, cancel_initiator AS initiator, refund_minor::text AS refund
         FROM bookings.booking WHERE id = $1`,
      [c.id],
    );
    expect(row).toEqual({ reason: 'not_decided_before_start', initiator: null, refund: '677000' });
    expect(await refundDueOf(c.id)).toEqual([
      expect.objectContaining({ initiator: 'system', systemReason: 'not_decided_before_start', refundMinor: '677000' }),
    ]);
    await drainAll();
    expect(await refundLotsOfBooking(c.id)).toBe(0);
    expect(await usableOf('R-8')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'pending at start');
  });
});

describe('OQ-217 / OQ-210 the cap: a reversed payment, and an open balance taking the credit first', () => {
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
    await sagaConsumers(h).drain();
  }

  it('OQ-217 / OQ-210: a confirmed booking whose payment was reversed, cancelled at 100%: the refund settles the reopened invoice and gives no free credit', async () => {
    const tok = await consumerFor('R-9');
    const c = await paidBooking(tok, tierHall, 'R-9', slotAhead(80));
    await reverse(c.paymentId);
    expect(await invoiceOf(c.id)).toMatchObject({ status: 'posted', paid: '0' });
    const res = await cancel(tok, c.id, { version: await versionOf(c.id) });
    expect(res.body).toMatchObject({ refund: '677000' });
    await drainAll();
    const invoice = (await invoiceOf(c.id))!;
    expect(invoice).toMatchObject({ status: 'paid', paid: '677000' });
    expect((await refundLots(invoice.id)).map((l) => l.original)).toEqual(['677000']);
    expect(await usableOf('R-9')).toBe(0n);
    const credited = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM receivables.outbox_event WHERE type = 'receivables.booking-refund.credited.v1'
          AND payload->>'bookingId' = $1`,
      [c.id],
    );
    expect(credited.map((x) => x.payload)).toEqual([
      expect.objectContaining({ requestedMinor: '677000', creditedMinor: '677000', appliedMinor: '677000' }),
    ]);
    await expectMoneyIdentities(h, a.tenantId, 'reversed then cancelled');
  });

  it('OQ-210 / BR-BIL-05: an invoice with an open balance takes the refund credit first: a 50% refund leaves it partly paid and no free credit', async () => {
    const tok = await consumerFor('R-10');
    const c = await paidBooking(tok, tierHall, 'R-10', slotAhead(37));
    await reverse(c.paymentId);
    const res = await cancel(tok, c.id, { version: await versionOf(c.id) });
    expect(res.body).toMatchObject({ refund: '588500' });
    await drainAll();
    expect(await invoiceOf(c.id)).toMatchObject({ status: 'partially_paid', paid: '588500' });
    expect(await usableOf('R-10')).toBe(0n);
    await expectMoneyIdentities(h, a.tenantId, 'open balance first');
  });
});

describe('ADR-0006 duplicate and reordered refund-due give one lot', () => {
  it('OQ-210 / OQ-128: a refund that arrives before its confirmation was settled is retried; redeliveries and a reversed order change nothing', async () => {
    const tok = await consumerFor('R-11');
    const startsAt = farSlot();
    const body = { amenityId: hall, startsAt: [startsAt], headCount: 1, unitId: units['R-11'] };
    const q = await quote(tok, body);
    const held = await book(tok, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' });
    const o = await order(tok, held.body.id as string);
    const paid = await gw().checkout(o.body.checkout.orderId as string);
    expect((await webhook(gw().webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).status).toBe(200);
    const id = held.body.id as string;
    const saga = sagaConsumers(h);
    // Bookings decides (confirmed) but Receivables has not settled the confirmation yet.
    await saga.deliverPayments();
    expect(await statusOf(id)).toBe('confirmed');
    const res = await cancel(tok, id, { version: await versionOf(id) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const r = refundConsumers(h);
    const early = await r.deliverRefunds();
    expect(early.retried).toBeGreaterThanOrEqual(1);
    expect(await refundLotsOfBooking(id)).toBe(0);
    await saga.drain();
    await r.deliverRefunds();
    await r.deliverRefunds({ shuffle: true });
    await r.deliverRefunds();
    expect(await refundLotsOfBooking(id)).toBe(1);
    expect(await usableOf('R-11')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'reordered refund');
  });
});

describe('@isolation BR-ACC-01 / NFR-08 the cancellation preview and the refund consumers', () => {
  it('@isolation BR-ACC-01: the booker and staff read the preview; an accountant is 403; another resident, another property and another tenant are 404 with exactly one denial row each; validation 400 (a malformed path id 404, H-2)', async () => {
    const tok = await consumerFor('R-12');
    const c = await paidBooking(tok, hall, 'R-12', farSlot());
    expect((await preview(tok, c.id)).status).toBe(200);
    expect((await preview(admin, c.id)).body).toMatchObject({ initiator: 'staff', total: '677000' });
    expect((await preview(await freshToken(h, a.pm), c.id)).status).toBe(200);
    expect((await preview(await freshToken(h, a.frontDesk), c.id)).status).toBe(200);
    const accountant = await preview(await freshToken(h, a.accountant), c.id);
    expect([accountant.status, accountant.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    const own = await preview(tok, c.id, { propertyInitiated: 'true' });
    expect([own.status, own.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    const before = Number((await denialRows(h, c.id))[0]!.n);
    const neighbour = await consumerFor('R-13');
    expect((await preview(neighbour, c.id)).status).toBe(404);
    expect(Number((await denialRows(h, c.id))[0]!.n)).toBe(before + 1);
    expect((await preview(tok, c.id, {}, a.p2)).status).toBe(404);
    expect(Number((await denialRows(h, c.id))[0]!.n)).toBe(before + 2);
    expect((await preview(await freshToken(h, b.consumer), c.id, {}, b.p1)).status).toBe(404);
    expect(Number((await denialRows(h, c.id))[0]!.n)).toBe(before + 3);
    // H-2: a malformed path id answers 404 like a missing record (reveals nothing); a bad query value is 400.
    expect((await preview(tok, 'not-a-uuid')).status).toBe(404);
    expect((await preview(tok, c.id, { propertyInitiated: 'yes' })).status).toBe(400);
    expect((await preview(tok, c.id, { fields: 'total' })).body).toEqual({ total: '677000' });
    expect(await statusOf(c.id)).toBe('confirmed');
  });

  it('@isolation NFR-08: the pending-at-start sweep of tenant B leaves tenant A untouched; a refund-due in tenant B naming a booking of A credits nothing', async () => {
    const tok = await consumerFor('R-14');
    const startsAt = farSlot();
    const c = await paidBooking(tok, approvalHall, 'R-14', startsAt);
    const at = new Date(startsAt);
    const result = await withTenantTransaction(h.db.appPool, { tenantId: b.tenantId }, (tx) =>
      new BookingScheduledJobs({
        uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: SWEEP_KEK, ids: h.ids, clock: { now: () => at } }),
        clock: { now: () => at },
        ids: h.ids,
        batchSize: 500,
      }).rejectUndecidedAtStartBatch(b.tenantId),
    );
    expect(result.outcome.rejected).toBe(0);
    expect(await statusOf(c.id)).toBe('pending_approval');
    const outcome = await refundConsumers(h).refunds.handle({
      eventId: h.ids.next(),
      tenantId: b.tenantId,
      propertyId: b.p1,
      payload: {
        bookingId: c.id,
        amenityId: approvalHall,
        memberId: c.memberId,
        unitId: units['R-14'],
        accountId: h.ids.next(),
        status: 'cancelled',
        initiator: 'consumer',
        feeMinor: '150000',
        taxMinor: '27000',
        depositMinor: '500000',
        refundMinor: '677000',
      },
    });
    // F7 (fix pass): nothing of the booking exists in tenant B: an alerted unplaced outcome that credits nothing.
    expect(outcome).toBe('unplaced');
    expect(await usableOf('R-14')).toBe(0n);
    expect(await refundLotsOfBooking(c.id)).toBe(0);
  });
});

describe('@concurrency BR-MNY-04 a refund credit racing an invoice posting', () => {
  it('@concurrency BR-MNY-04 / BR-BIL-05: a booking refund credited while ad-hoc invoices of the same account post never double-spends; every lot holds what it was given less what was applied', async () => {
    for (let i = 0; i < 3; i += 1) {
      const unitCode = `R-${15 + i}`;
      const tok = await consumerFor(unitCode);
      const c = await paidBooking(tok, tierHall, unitCode, slotAhead(90 + 24 * i));
      const res = await cancel(tok, c.id, { version: await versionOf(c.id) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await sagaConsumers(h).drain();
      const r = refundConsumers(h);
      const [, ...posted] = await Promise.all([
        r.deliverRefunds(),
        postInvoice(h, admin, P, unitBody(units[unitCode]!, [LINE])),
        postInvoice(h, admin, P, unitBody(units[unitCode]!, [LINE])),
      ]);
      for (const p of posted) expect(p.status, JSON.stringify(p.body)).toBe(201);
      await r.deliverRefunds();
      expect(await refundLotsOfBooking(c.id)).toBe(1);
      const applied = await sql<{ n: string }>(
        h,
        `SELECT COALESCE(sum(x.amount_minor), 0)::text AS n FROM receivables.credit_application x
           JOIN receivables.advance_credit l ON l.id = x.lot_id
           JOIN receivables.invoice i ON i.id = l.ref_id
          WHERE l.origin = 'booking_refund' AND i.booking_reference = $1`,
        [c.id],
      );
      expect(BigInt(applied[0]!.n)).toBeLessThanOrEqual(677_000n);
      await expectMoneyIdentities(h, a.tenantId, `refund vs posting ${i}`);
    }
  }, 600_000);
});
