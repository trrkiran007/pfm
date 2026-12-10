import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgInvoiceRepository, type FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { drainRunPosts } from './support/e2e-worker';
import { startHarness, type Harness } from './support/harness';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { refundConsumers } from './support/refunds';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { expectMoneyIdentities, sagaConsumers } from './support/saga';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld } from './support/world';

/**
 * I6 slice 5 fix pass over HTTP and PostgreSQL (BR-BKG-05, OQ-210, OQ-212, OQ-217, OQ-262, OQ-264, OQ-268 / R21, OQ-271 / R23,
 * OQ-274, BR-BIL-05, BR-MNY-04, ADR-0006, ADR-0015). With the saga and refund consumers driven as the worker drives them:
 * - F1: a refund credited, then the payment reversed: the reopened booking invoice is paid again from the refund lot's unspent
 *   remainder in the reversal transaction (no usable credit left, a later pay-from-credit is INSUFFICIENT_CREDIT); a remainder
 *   already spent leaves the debt on the invoice, audited.
 * - F2: a settlement waiting for the booking lock the refund holds runs after it; the refund is never lost.
 * - F3: a not_postable confirmed booking cancelled in the 0% tier releases its deposit only; fee and tax stay reserved.
 * - F4: a full-basis refund (property cancellation, rejection) returns the whole total, round-off included (677,100).
 * - F5 / F6: refund-due of a rejection before Receivables saw rejected.v1 releases at once, once; the member is told.
 * - F9: the statement answers booking_refund and documents every value it answers.
 * - F12: a refund credit racing a recurring invoice run posting on the same account never double-spends.
 * BR-MNY-04 after every scenario. Synthetic data only.
 */
let h: Harness;
let a: TenantWorld;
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
const KEY_ID = 'rzp_test_SYNTHS50502';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S5-0502';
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
  const name = `Slice Five Fix Resident ${mobileSerial}`;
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
  a = (await buildWorld(h)).alpha;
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
        body: { legalName: 'Slice Five Fix Refund Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: KEY_ID, keySecret: 'SYNTH-KEY-SECRET-S5-0502', webhookSecret: WEBHOOK_SECRET },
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

async function reverse(paymentId: string) {
  const acc = await freshToken(h, a.accountant);
  const req = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests`, {
    token: acc,
    body: { reason: 'Synthetic chargeback' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(req.status, JSON.stringify(req.body)).toBe(201);
  const r0 = (req.body.reversalRequests as { id: string; version: number }[])[0]!;
  const ok = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests/${r0.id}/approve`, {
    token: admin,
    body: { version: r0.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
}
const accountOf = async (unitCode: string) =>
  (
    await sql<{ id: string }>(h, `SELECT id FROM receivables.billable_account WHERE unit_id = $1`, [units[unitCode]])
  )[0]!.id;
const balancesOf = async (unitCode: string) =>
  (
    await sql<{ balance: string; advance: string }>(
      h,
      `SELECT balance_minor::text AS balance, advance_balance_minor::text AS advance FROM receivables.billable_account
        WHERE unit_id = $1`,
      [units[unitCode]],
    )
  )[0];
const ledgerTypes = async (unitCode: string) =>
  (
    await sql<{ t: string }>(
      h,
      `SELECT l.entry_type AS t FROM receivables.ledger_entry l JOIN receivables.billable_account ba ON ba.id = l.account_id
        WHERE ba.unit_id = $1 ORDER BY l.seq`,
      [units[unitCode]],
    )
  ).map((r) => r.t);
const liveReservedOf = async (bookingId: string) =>
  BigInt(
    (
      await sql<{ n: string }>(
        h,
        `SELECT COALESCE(sum(r.amount_minor), 0)::text AS n FROM receivables.advance_reservation r
          WHERE r.booking_id = $1 AND r.kind = 'reserve'
            AND NOT EXISTS (SELECT 1 FROM receivables.advance_reservation y WHERE y.releases_id = r.id)`,
        [bookingId],
      )
    )[0]!.n,
  );
const creditedOf = async (bookingId: string) =>
  (
    await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM receivables.outbox_event WHERE type = 'receivables.booking-refund.credited.v1'
          AND payload->>'bookingId' = $1`,
      [bookingId],
    )
  ).map((x) => x.payload);

describe('OQ-217 / OQ-210 (F1) a refund credited, then the payment reversed', () => {
  it('OQ-217 (PR2): the reopened booking invoice is paid again from the refund lot in the reversal transaction; nothing usable is left', async () => {
    const tok = await consumerFor('R-1');
    const c = await paidBooking(tok, hall, 'R-1', farSlot());
    expect((await cancel(tok, c.id, { version: await versionOf(c.id) })).status).toBe(200);
    await drainAll();
    expect(await usableOf('R-1')).toBe(677_000n);
    await reverse(c.paymentId);
    // In the reversal transaction itself: no consumer has run since.
    expect(await invoiceOf(c.id)).toMatchObject({ status: 'paid', total: '677000', paid: '677000' });
    expect(await usableOf('R-1')).toBe(0n);
    expect(await balancesOf('R-1')).toEqual({ balance: '0', advance: '0' });
    expect((await ledgerTypes('R-1')).slice(-2)).toEqual(['payment_reversed', 'credit_applied']);
    await drainAll();
    expect(await refundLotsOfBooking(c.id)).toBe(1);
    await expectMoneyIdentities(h, a.tenantId, 'F1 PR2');
  });

  it('OQ-217 / OQ-213 (PR2b): the refund lot no longer backed by money cannot pay a new booking from credit (422 INSUFFICIENT_CREDIT)', async () => {
    const tok = await consumerFor('R-2');
    const c = await paidBooking(tok, hall, 'R-2', farSlot());
    expect((await cancel(tok, c.id, { version: await versionOf(c.id) })).status).toBe(200);
    await drainAll();
    await reverse(c.paymentId);
    await drainAll();
    const body = { amenityId: hall, startsAt: [farSlot()], headCount: 1, unitId: units['R-2'] };
    const q = await quote(tok, body);
    const held = await book(tok, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'account_credit' });
    expect(held.status, JSON.stringify(held.body)).toBe(201);
    const pay = await h.req('post', `/properties/${P}/bookings/${held.body.id}/pay-from-credit`, {
      token: tok,
      body: {},
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect([pay.status, pay.body.error?.code]).toEqual([422, 'INSUFFICIENT_CREDIT']);
    expect(await invoiceOf(c.id)).toMatchObject({ status: 'paid', paid: '677000' });
    await expectMoneyIdentities(h, a.tenantId, 'F1 PR2b');
  });

  it('OQ-217: a refund lot partly spent meanwhile settles what it still holds; the rest stays a debt on the invoice (audited, ids only)', async () => {
    const tok = await consumerFor('R-3');
    const c = await paidBooking(tok, hall, 'R-3', farSlot());
    expect((await cancel(tok, c.id, { version: await versionOf(c.id) })).status).toBe(200);
    await drainAll();
    const spent = await postInvoice(h, admin, P, unitBody(units['R-3']!, [LINE]));
    expect(spent.status, JSON.stringify(spent.body)).toBe(201);
    expect(await usableOf('R-3')).toBe(559_000n);
    await reverse(c.paymentId);
    const invoice = (await invoiceOf(c.id))!;
    expect(invoice).toMatchObject({ status: 'partially_paid', paid: '559000' });
    expect(await usableOf('R-3')).toBe(0n);
    const audit = await sql<{ after: Record<string, unknown> }>(
      h,
      `SELECT after FROM audit.audit_log WHERE action = 'receivables.booking.refund_debt' AND entity_id = $1`,
      [invoice.id],
    );
    expect(audit.map((x) => x.after)).toEqual([
      expect.objectContaining({ invoiceId: invoice.id, appliedMinor: '559000', debtMinor: '118000' }),
    ]);
    await expectMoneyIdentities(h, a.tenantId, 'F1 debt');
  });
});

describe('OQ-262 (F2) the settlement and the refund serialise on the booking lock', () => {
  it('OQ-262: a refund that reads while the confirmation settles is never lost: it waits, is retried, and credits the invoice once', async () => {
    const tok = await consumerFor('R-4');
    const body = { amenityId: hall, startsAt: [farSlot()], headCount: 1, unitId: units['R-4'] };
    const q = await quote(tok, body);
    const held = await book(tok, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' });
    const id = held.body.id as string;
    const o = await order(tok, id);
    const paid = await gw().checkout(o.body.checkout.orderId as string);
    expect((await webhook(gw().webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).status).toBe(200);
    const saga = sagaConsumers(h);
    await saga.deliverPayments();
    expect(await statusOf(id)).toBe('confirmed');
    expect((await cancel(tok, id, { version: await versionOf(id) })).status).toBe(200);
    const due = await sql<{ id: string; tenant_id: string; property_id: string; payload: Record<string, unknown> }>(
      h,
      `SELECT id, tenant_id, property_id, payload FROM bookings.outbox_event
        WHERE type = 'bookings.booking.refund-due.v1' AND aggregate_id = $1`,
      [id],
    );
    const r = refundConsumers(h);
    const proto = PgInvoiceRepository.prototype as unknown as { liveOfBooking(b: string): Promise<unknown> };
    const original = proto.liveOfBooking;
    let release!: () => void;
    const gate = new Promise<void>((x) => (release = x));
    let paused!: () => void;
    const reading = new Promise<void>((x) => (paused = x));
    let armed = true;
    proto.liveOfBooking = async function (this: unknown, bookingId: string) {
      const found = await original.call(this, bookingId);
      if (armed && bookingId === id) {
        armed = false;
        paused();
        await gate;
      }
      return found;
    };
    let first: Promise<string>;
    try {
      first = r.refunds
        .handle({
          eventId: due[0]!.id,
          tenantId: due[0]!.tenant_id,
          propertyId: due[0]!.property_id,
          payload: due[0]!.payload,
        })
        .catch((e: Error) => `retried:${e.constructor.name}`);
      await reading;
      const settling = saga.deliverDecisions();
      await new Promise((x) => setTimeout(x, 400));
      release();
      expect(await first).toBe('retried:BookingRefundNotReady');
      await settling;
    } finally {
      proto.liveOfBooking = original;
    }
    expect(await invoiceOf(id)).toMatchObject({ status: 'paid', paid: '677000' });
    await r.deliverRefunds();
    await r.deliverRefunds();
    const invoice = (await invoiceOf(id))!;
    expect((await refundLots(invoice.id)).map((l) => l.original)).toEqual(['677000']);
    expect(await usableOf('R-4')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'F2 interleaving');
  });
});

describe('BR-BKG-05 / OQ-264 (F3, PR4) a not_postable charge releases only the refund', () => {
  it('BR-BKG-05: cancelled in the 0% tier, only the deposit becomes ordinary credit; fee and tax stay reserved for staff; the member is told what was credited', async () => {
    const tok = await consumerFor('R-5');
    const startsAt = slotAhead(3);
    const body = { amenityId: tierHall, startsAt: [startsAt], headCount: 1, unitId: units['R-5'] };
    const q = await quote(tok, body);
    const held = await book(tok, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' });
    const id = held.body.id as string;
    const o = await order(tok, id);
    const paid = await gw().checkout(o.body.checkout.orderId as string);
    expect((await webhook(gw().webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).status).toBe(200);
    const saga = sagaConsumers(h);
    await saga.deliverPayments();
    expect(await statusOf(id)).toBe('confirmed');
    // Receivables refuses the settlement (snapshot_mismatch): the confirmation's facts are made to differ from the snapshot.
    await h.db.superPool.query(
      `UPDATE bookings.outbox_event SET payload = jsonb_set(payload, '{taxRateBp}', '1799'::jsonb)
        WHERE type = 'bookings.booking.confirmed.v1' AND aggregate_id = $1`,
      [id],
    );
    await saga.drain();
    const [charge] = await sql<{ settlement: string }>(
      h,
      `SELECT settlement FROM receivables.booking_charge WHERE booking_id = $1`,
      [id],
    );
    expect(charge?.settlement).toBe('not_postable');
    const res = await cancel(tok, id, { version: await versionOf(id) });
    expect([res.status, res.body.refund]).toEqual([200, '500000']);
    const { r } = await drainAll();
    expect(await usableOf('R-5')).toBe(500_000n);
    expect(await liveReservedOf(id)).toBe(177_000n);
    expect(await creditedOf(id)).toEqual([
      expect.objectContaining({
        invoiceId: null,
        requestedMinor: '500000',
        creditedMinor: '500000',
        appliedMinor: '0',
      }),
    ]);
    expect(r.notices.filter((n) => n.templateKey === 'booking.refund_credited').length).toBeGreaterThanOrEqual(1);
    await expectMoneyIdentities(h, a.tenantId, 'F3 PR4');
  });
});

describe('ADR-0006 / OQ-274 (F5, F6) refund-due before Receivables saw the rejection', () => {
  it('BKG-07 / OQ-212: the refund consumer closes the charge and releases the reservation at once, once; the later rejected.v1 changes nothing; the member is told', async () => {
    const tok = await consumerFor('R-6');
    const c = await paidBooking(tok, approvalHall, 'R-6', farSlot());
    expect(await statusOf(c.id)).toBe('pending_approval');
    const res = await h.post(`/properties/${P}/bookings/${c.id}/reject`, admin, {
      version: await versionOf(c.id),
      reason: 'Society event',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await refundDueOf(c.id)).toEqual([expect.objectContaining({ previousStatus: 'pending_approval' })]);
    const r = refundConsumers(h);
    const early = await r.deliverRefunds();
    expect(early.retried).toBe(0);
    expect(await usableOf('R-6')).toBe(677_000n);
    expect(await liveReservedOf(c.id)).toBe(0n);
    await sagaConsumers(h).drain();
    await r.deliverRefunds();
    await r.deliverCredited();
    expect(await usableOf('R-6')).toBe(677_000n);
    expect(await refundLotsOfBooking(c.id)).toBe(0);
    expect(await creditedOf(c.id)).toEqual([
      expect.objectContaining({ invoiceId: null, requestedMinor: '677000', creditedMinor: '677000' }),
    ]);
    expect(
      r.notices.filter((n) => n.templateKey === 'booking.refund_credited' && n.memberId === c.memberId),
    ).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'F5 early refund');
  });
});

describe('OQ-271 (R23, F9, PR1) the statement answers booking_refund within its documented values', () => {
  it('OQ-271: a refunded booking’s statement has a booking_refund line, and every entry type answered is documented', async () => {
    const tok = await consumerFor('R-7');
    const c = await paidBooking(tok, hall, 'R-7', farSlot());
    expect((await cancel(tok, c.id, { version: await versionOf(c.id) })).status).toBe(200);
    await drainAll();
    const today = new Date(h.clock.now().getTime() + 330 * 60_000).toISOString().slice(0, 10);
    const from = new Date(h.clock.now().getTime() + 330 * 60_000 - 20 * 86_400_000).toISOString().slice(0, 10);
    const res = await h.get(`/properties/${P}/accounts/${await accountOf('R-7')}/statement`, admin, {
      from,
      to: today,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const types = (res.body.lines as { entryType: string }[]).map((l) => l.entryType);
    expect(types).toContain('booking_refund');
    const spec = JSON.parse(
      readFileSync(join(__dirname, '..', '..', '..', 'packages', 'contracts', 'openapi', 'openapi.json'), 'utf8'),
    ) as { components: { schemas: Record<string, { properties: { entryType: { enum: string[] } } }> } };
    const documented = spec.components.schemas.StatementLine!.properties.entryType.enum;
    expect(types.filter((t) => !documented.includes(t))).toEqual([]);
  });
});

describe('@concurrency BR-MNY-04 (F12) a refund credit racing a recurring invoice run posting', () => {
  it('@concurrency BR-MNY-04 / BR-BIL-05: the run invoice takes from the refund lot only what the lot holds once; applied + free = the refund exactly', async () => {
    const tok = await consumerFor('R-8');
    const c = await paidBooking(tok, hall, 'R-8', farSlot());
    const head = await newHead();
    const plan = await h.post(`/properties/${P}/fee-plans`, admin, {
      name: `Fix plan ${h.ids.next().slice(-6)}`,
      cycle: 'monthly',
      lines: [{ kind: 'fixed', chargeHeadId: head, amountMinor: 50000 }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    const asg = await h.post(`/properties/${P}/fee-plan-assignments`, admin, {
      feePlanId: plan.body.id,
      targetType: 'unit',
      targetId: units['R-8'],
    });
    expect(asg.status, JSON.stringify(asg.body)).toBe(201);
    const st = await h.get(`/properties/${P}/billing-settings`, admin);
    expect(
      (await h.patch(`/properties/${P}/billing-settings`, admin, { version: st.body.version, skipVacantUnits: false }))
        .status,
    ).toBe(200);
    const now = h.clock.now();
    const period = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
    const run = await h.req('post', `/properties/${P}/invoice-runs`, {
      token: admin,
      body: { kind: 'recurring', period },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    expect((await cancel(tok, c.id, { version: await versionOf(c.id) })).status).toBe(200);
    await sagaConsumers(h).drain();
    const post = await h.req('post', `/properties/${P}/invoice-runs/${run.body.id}/post`, {
      token: admin,
      body: { version: run.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(post.status, JSON.stringify(post.body)).toBe(202);
    const r = refundConsumers(h);
    const results = await Promise.allSettled([r.deliverRefunds(), drainRunPosts(h, P), r.deliverRefunds()]);
    expect(results.map((x) => x.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    await drainRunPosts(h, P);
    await r.deliverRefunds();
    const runInvoices = await sql<{ total: string; paid: string }>(
      h,
      `SELECT total_minor::text AS total, amount_paid_minor::text AS paid FROM receivables.invoice
        WHERE run_id = $1 AND account_id = $2`,
      [run.body.id, await accountOf('R-8')],
    );
    expect(runInvoices).toHaveLength(1);
    const runPaid = BigInt(runInvoices[0]!.paid);
    expect(runInvoices[0]!.total).toBe('59000');
    expect([0n, 59_000n]).toContain(runPaid);
    const invoice = (await invoiceOf(c.id))!;
    expect((await refundLots(invoice.id)).map((l) => l.original)).toEqual(['677000']);
    expect(runPaid + (await usableOf('R-8'))).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'F12 run race');
  });
});

describe('OQ-268 (R21, F4, PR5) a full-basis refund returns the round-off', () => {
  it('OQ-268 / OQ-54: a property cancellation of a 6,771.00 booking (round-off +29) previews, records and credits 677,100; a rejection with round-off -35 releases 677,000', async () => {
    const settings = await h.get(`/properties/${P}/billing-settings`, admin);
    expect(
      (
        await h.patch(`/properties/${P}/billing-settings`, admin, {
          version: settings.body.version,
          roundOffEnabled: true,
        })
      ).status,
    ).toBe(200);
    try {
      const head = await newHead();
      const up = await newAmenity({ basis: 'per_slot', standard: '150060', deposit: '500000', chargeHeadId: head });
      const down = await newAmenity(
        { basis: 'per_slot', standard: '150030', deposit: '500000', chargeHeadId: head },
        { mode: 'exclusive', approvalMode: 'staff_approval' },
      );
      const tok = await consumerFor('R-9');
      const c = await paidBooking(tok, up, 'R-9', farSlot());
      expect(await invoiceOf(c.id)).toMatchObject({ total: '677100', paid: '677100' });
      const p = await preview(admin, c.id, { propertyInitiated: 'true' });
      expect(p.body).toMatchObject({
        basis: 'full',
        fee: '150060',
        tax: '27011',
        deposit: '500000',
        roundOff: '29',
        total: '677100',
      });
      const res = await cancel(admin, c.id, {
        version: await versionOf(c.id),
        reason: 'Hall under repair',
        propertyInitiated: true,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({
        refund: '677100',
        refundSplit: { fee: '150060', tax: '27011', deposit: '500000', roundOff: '29' },
      });
      await drainAll();
      const invoice = (await invoiceOf(c.id))!;
      expect((await refundLots(invoice.id)).map((l) => l.original)).toEqual(['677100']);
      expect(invoice).toMatchObject({ status: 'paid', paid: '677100' });
      expect(await usableOf('R-9')).toBe(677_100n);

      const tok2 = await consumerFor('R-10');
      const d = await paidBooking(tok2, down, 'R-10', farSlot());
      expect(await statusOf(d.id)).toBe('pending_approval');
      const rej = await h.post(`/properties/${P}/bookings/${d.id}/reject`, admin, {
        version: await versionOf(d.id),
        reason: 'Society event',
      });
      expect(rej.status, JSON.stringify(rej.body)).toBe(200);
      expect(rej.body).toMatchObject({
        refund: '677000',
        refundSplit: { fee: '150030', tax: '27005', roundOff: '-35' },
      });
      await drainAll();
      expect(await usableOf('R-10')).toBe(677_000n);
      expect(await refundDueOf(d.id)).toEqual([
        expect.objectContaining({ roundOffMinor: '-35', refundMinor: '677000' }),
      ]);
      await expectMoneyIdentities(h, a.tenantId, 'F4 round-off');
    } finally {
      const s2 = await h.get(`/properties/${P}/billing-settings`, admin);
      await h.patch(`/properties/${P}/billing-settings`, admin, { version: s2.body.version, roundOffEnabled: false });
    }
  });
});
