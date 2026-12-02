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
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { expectMoneyIdentities, sagaConsumers } from './support/saga';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 4 fix pass over HTTP and PostgreSQL: the contract-tester's probes made tests and every fix proved end to end (F1 credit
 * never confirms late; F2 a confirmed booking's cancellation leaves its reservation; F3 no reservation leaks; F4 a reversal
 * releases its payment's reservation; F9 a booking invoice is not cancelled; F10 R18 late approval; F11 R19 bookingId; F12 R20
 * payment-reversed event and the unplaced notice from the outbox; F13 R14 the guarded switch; F16 the mutants). Earlier slice 4
 * header (ADR-0006 steps 3 to 6; BKG-04, BKG-07, AMN-04, BR-BKG-01, BR-BKG-02, BR-BKG-03,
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
const units: Record<string, string> = {};
const KEY_ID = 'rzp_test_SYNTHS40402';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S4-0402';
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
  const mobile = `+9198000042${String(10 + mobileSerial++).padStart(2, '0')}`;
  const name = `Slice Four Fix Resident ${mobileSerial}`;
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
  const codes = Array.from({ length: 48 }, (_, i) => `S-${i + 1}`);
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
        body: { legalName: 'Slice Four Fix Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: KEY_ID, keySecret: 'SYNTH-KEY-SECRET-S4-0402', webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  head18 = await newHead();
  const price = { basis: 'per_slot', standard: '150000', deposit: '500000', chargeHeadId: head18 };
  hall = await newAmenity(price);
  approvalHall = await newAmenity(price, { mode: 'exclusive', approvalMode: 'staff_approval' });
}, 900_000);

afterAll(async () => {
  await h?.close();
});

/* ---------------- fix pass helpers ---------------- */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Port = Record<string, any>;
/** The bookings checkout port as the composition bound it (a test seam over Receivables' published command). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const checkoutPort = () => (h.built.services.bookingPayments as any).d.checkout as Port;
const chargeOf = async (bookingId: string) =>
  (
    await sql<{ settlement: string; reason: string | null }>(
      h,
      `SELECT settlement, settlement_reason AS reason FROM receivables.booking_charge WHERE booking_id = $1`,
      [bookingId],
    )
  )[0] ?? null;
const releasesOf = async (bookingId: string) =>
  (
    await sql<{ reason: string }>(
      h,
      `SELECT release_reason AS reason FROM receivables.advance_reservation WHERE booking_id = $1 AND kind = 'release'
        ORDER BY created_at, id`,
      [bookingId],
    )
  ).map((r) => r.reason);
const closureOf = async (bookingId: string) =>
  (
    await sql<{ reason: string }>(h, `SELECT reason FROM receivables.booking_closure WHERE booking_id = $1`, [
      bookingId,
    ])
  ).map((r) => r.reason);
const switchOption = (token: string, bookingId: string, body: object, key: string | null = newKey(h), propertyId = P) =>
  h.req('post', `/properties/${propertyId}/bookings/${bookingId}/payment-option`, {
    token,
    body,
    headers: key ? { 'Idempotency-Key': key } : {},
  });
const versionOf = async (bookingId: string) =>
  Number((await sql<{ v: number }>(h, `SELECT version AS v FROM bookings.booking WHERE id = $1`, [bookingId]))[0]!.v);
const denials = async (id: string) => Number((await denialRows(h, id))[0]!.n);

async function reverseOnline(paymentId: string) {
  const acc = await freshToken(h, a.accountant);
  const adm = await freshToken(h, a.admin);
  const req = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests`, {
    token: acc,
    body: { reason: 'Synthetic chargeback' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(req.status, JSON.stringify(req.body)).toBe(201);
  const rq = (req.body.reversalRequests as { id: string; version: number }[])[0]!;
  const ok = await h.req('post', `/properties/${P}/payments/${paymentId}/reversal-requests/${rq.id}/approve`, {
    token: adm,
    body: { version: rq.version },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
}

/** Adds one booking payment's worth (677,000) of ordinary credit to `unitCode`: a late payment whose slot was taken. */
async function addCredit(tok: string, unitCode: string, other: string, otherUnit: string) {
  const c = await paidCheckout(tok, hall, unitCode);
  const moved = await pastExpiry(c.id);
  try {
    expect((await hold(other, hall, otherUnit, 'online', c.slot)).res.status).toBe(201);
    expect((await webhook(c.delivery)).status).toBe(200);
    await sagaConsumers(h).drain();
  } finally {
    h.clock.advanceMs(-moved);
  }
}

/** A resident of `unitCode` with `times` x 677,000 of ordinary credit (the neighbour of `otherUnit` takes the slots). */
async function creditedResident(unitCode: string, otherUnit: string, times = 1) {
  const tok = await consumerFor(unitCode);
  const other = await consumerFor(otherUnit);
  for (let i = 0; i < times; i += 1) await addCredit(tok, unitCode, other, otherUnit);
  expect(await usableOf(unitCode)).toBe(677_000n * BigInt(times));
  return { tok, other };
}

/* ---------------- F1 / F3 / F4: no credit confirms late, no reservation leaks ---------------- */
describe('OQ-213 / OQ-262 / OQ-217 the fix pass probes as tests (F1, F3, F4)', () => {
  it('OQ-217 / F4 (P1): a reversal delivered before its success leaves no live reservation; released once, reason reversed', async () => {
    const tok = await consumerFor('S-1');
    const c = await paidCheckout(tok, hall, 'S-1');
    expect((await webhook(c.delivery)).status).toBe(200);
    await reverseOnline(c.paymentId);
    expect(await liveReservations(c.id)).toBe(0);
    expect(await releasesOf(c.id)).toEqual(['reversed']);
    const saga = sagaConsumers(h);
    await saga.deliverPayments({ shuffle: true });
    expect(await statusOf(c.id)).toBe('held');
    const moved = await pastExpiry(c.id);
    try {
      await sweep();
      await saga.drain();
    } finally {
      h.clock.advanceMs(-moved);
    }
    expect(await statusOf(c.id)).toBe('expired');
    expect(await liveReservations(c.id)).toBe(0);
    expect(await releasesOf(c.id)).toEqual(['reversed']);
    expect(await invoicesOf(c.id)).toEqual([]);
    await expectMoneyIdentities(h, a.tenantId, 'F4 reversal first');
  });

  it('OQ-213 / F1 (P2): the hold expires and Receivables consumes expired.v1 between the reservation and the decision: 409 HOLD_EXPIRED, nothing confirmed or invoiced, the credit usable again', async () => {
    const { tok } = await creditedResident('S-2', 'S-3');
    const held = await hold(tok, hall, 'S-2', 'account_credit');
    expect(held.res.status, JSON.stringify(held.res.body)).toBe(201);
    const port = checkoutPort();
    const orig = port.reserveCredit;
    const saga = sagaConsumers(h);
    let moved = 0;
    port.reserveCredit = async (input: unknown) => {
      const r = await orig(input);
      moved = await pastExpiry(held.id);
      await sweep();
      await saga.deliverDecisions();
      return r;
    };
    let paid: Awaited<ReturnType<typeof payFromCredit>>;
    try {
      paid = await payFromCredit(tok, held.id);
      await saga.drain();
    } finally {
      port.reserveCredit = orig;
      h.clock.advanceMs(-moved);
    }
    expect([paid.status, paid.body.error?.code]).toEqual([409, 'HOLD_EXPIRED']);
    expect(await statusOf(held.id)).toBe('expired');
    expect(await invoicesOf(held.id)).toEqual([]);
    expect(await decisionsOf(held.id)).toEqual([]);
    expect(await liveReservations(held.id)).toBe(0);
    expect(await usableOf('S-2')).toBe(677_000n);
    expect((await chargeOf(held.id))?.settlement).toBe('released');
    await expectMoneyIdentities(h, a.tenantId, 'F1 P2');
  });

  it('OQ-262 / F3a: expired.v1 consumed before the reservation (a crash between): the closed marker refuses it 409 HOLD_EXPIRED; nothing is reserved', async () => {
    const { tok } = await creditedResident('S-4', 'S-5');
    const held = await hold(tok, hall, 'S-4', 'account_credit');
    const port = checkoutPort();
    const orig = port.reserveCredit;
    let moved = 0;
    port.reserveCredit = async (input: unknown) => {
      moved = await pastExpiry(held.id);
      await sweep();
      await sagaConsumers(h).deliverDecisions();
      return orig(input);
    };
    let paid: Awaited<ReturnType<typeof payFromCredit>>;
    try {
      paid = await payFromCredit(tok, held.id);
    } finally {
      port.reserveCredit = orig;
      h.clock.advanceMs(-moved);
    }
    expect([paid.status, paid.body.error?.code]).toEqual([409, 'HOLD_EXPIRED']);
    expect(await closureOf(held.id)).toEqual(['expired']);
    expect(await reservedAtCapture(held.id)).toBe(0);
    expect(await usableOf('S-4')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'F3a');
  });

  it('OQ-213 (P3): two pay-from-credit requests with different keys at once: one 200, one 409; one reservation, none live, one paid invoice', async () => {
    const { tok } = await creditedResident('S-6', 'S-7');
    const held = await hold(tok, hall, 'S-6', 'account_credit');
    const rs = await Promise.all([payFromCredit(tok, held.id), payFromCredit(tok, held.id)]);
    await sagaConsumers(h).drain();
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await reservedAtCapture(held.id)).toBe(1);
    expect(await liveReservations(held.id)).toBe(0);
    expect(await invoicesOf(held.id)).toEqual([expect.objectContaining({ status: 'paid', total: '677000' })]);
    expect(await usableOf('S-6')).toBe(0n);
    await expectMoneyIdentities(h, a.tenantId, 'P3');
  });

  it('OQ-262 / F3 (P3b): a second request that read the hold before the first confirmed and reaches Receivables after the settlement is refused; nothing stays reserved', async () => {
    const { tok } = await creditedResident('S-8', 'S-9', 2);
    const held = await hold(tok, hall, 'S-8', 'account_credit');
    const port = checkoutPort();
    const orig = port.reserveCredit;
    const saga = sagaConsumers(h);
    let n = 0;
    let arrived!: () => void;
    const bothRead = new Promise<void>((r) => (arrived = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    port.reserveCredit = async (input: unknown) => {
      n += 1;
      if (n === 1) await bothRead;
      else {
        arrived();
        await gate;
      }
      return orig(input);
    };
    let answers: Awaited<ReturnType<typeof payFromCredit>>[];
    try {
      const all = [payFromCredit(tok, held.id), payFromCredit(tok, held.id)];
      const first = await Promise.race(all);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      await saga.drain();
      open();
      answers = await Promise.all(all);
      await saga.drain();
    } finally {
      port.reserveCredit = orig;
    }
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const refused = answers.find((r) => r.status === 409)!;
    expect(refused.body.error).toMatchObject({ code: 'INVALID_STATE', details: [{ reason: 'already_paid' }] });
    expect(await liveReservations(held.id)).toBe(0);
    expect(await reservedAtCapture(held.id)).toBe(1);
    expect(await usableOf('S-8')).toBe(677_000n);
    expect(await invoicesOf(held.id)).toEqual([expect.objectContaining({ status: 'paid' })]);
    await expectMoneyIdentities(h, a.tenantId, 'P3b');
  });

  it('OQ-213 / F1 / F16: the hold lapses and its slot is taken between the reservation and the decision: 409 HOLD_EXPIRED and the reservation released (was slot_taken)', async () => {
    const { tok, other } = await creditedResident('S-10', 'S-11');
    const held = await hold(tok, hall, 'S-10', 'account_credit');
    const port = checkoutPort();
    const orig = port.reserveCredit;
    let moved = 0;
    port.reserveCredit = async (input: unknown) => {
      const r = await orig(input);
      moved = await pastExpiry(held.id);
      expect((await hold(other, hall, 'S-11', 'online', held.slot)).res.status).toBe(201);
      return r;
    };
    let paid: Awaited<ReturnType<typeof payFromCredit>>;
    try {
      paid = await payFromCredit(tok, held.id);
    } finally {
      port.reserveCredit = orig;
      h.clock.advanceMs(-moved);
    }
    expect([paid.status, paid.body.error?.code]).toEqual([409, 'HOLD_EXPIRED']);
    expect(await liveReservations(held.id)).toBe(0);
    expect(await releasesOf(held.id)).toEqual(['unplaced']);
    expect(await usableOf('S-10')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'F1 slot taken');
  });

  it('OQ-212 (P6): expired.v1 consumed after the capture reserved the lot and before the late decision frees nothing of the payment lot', async () => {
    const tok = await consumerFor('S-12');
    const c = await paidCheckout(tok, hall, 'S-12');
    expect((await webhook(c.delivery)).status).toBe(200);
    const saga = sagaConsumers(h);
    const moved = await pastExpiry(c.id);
    let adHocId = '';
    try {
      await sweep();
      await saga.deliverDecisions();
      const posted = await postInvoice(h, await freshToken(h, a.admin), P, unitBody(units['S-12']!, [LINE]));
      expect(posted.status, JSON.stringify(posted.body)).toBe(201);
      adHocId = posted.body.id as string;
      await saga.drain();
    } finally {
      h.clock.advanceMs(-moved);
    }
    const [adHoc] = await sql<{ paid: string }>(
      h,
      `SELECT amount_paid_minor::text AS paid FROM receivables.invoice WHERE id = $1`,
      [adHocId],
    );
    expect(adHoc?.paid).toBe('0');
    expect(await invoicesOf(c.id)).toEqual([expect.objectContaining({ status: 'paid', paid: '677000' })]);
    await expectMoneyIdentities(h, a.tenantId, 'P6');
  });

  it('OQ-212 (P7, mutant Q3): two paid bookings of one account settled in reverse order each take only their own reserved lot', async () => {
    const tok = await consumerFor('S-13');
    const c1 = await paidCheckout(tok, hall, 'S-13');
    const c2 = await paidCheckout(tok, hall, 'S-13');
    expect((await webhook(c1.delivery)).status).toBe(200);
    expect((await webhook(c2.delivery)).status).toBe(200);
    const saga = sagaConsumers(h);
    await saga.deliverPayments();
    await saga.deliverDecisions({ shuffle: true });
    await saga.drain();
    expect(await invoicesOf(c1.id)).toEqual([expect.objectContaining({ status: 'paid' })]);
    expect(await invoicesOf(c2.id)).toEqual([expect.objectContaining({ status: 'paid' })]);
    await expectMoneyIdentities(h, a.tenantId, 'P7');
  });
});

/* ---------------- F2: a confirmed booking's cancellation leaves its reservation ---------------- */
describe('OQ-212 / F2 cancellation and confirmation delivered out of order', () => {
  it('OQ-212: cancelled.v1 of a confirmed booking consumed before its confirmed.v1 releases nothing; the invoice is posted and paid from the reserved lot', async () => {
    const tok = await consumerFor('S-14');
    const c = await paidCheckout(tok, hall, 'S-14');
    expect((await webhook(c.delivery)).status).toBe(200);
    const saga = sagaConsumers(h);
    await saga.deliverPayments();
    expect(await statusOf(c.id)).toBe('confirmed');
    const cancelled = await h.req('post', `/properties/${P}/bookings/${c.id}/cancel`, {
      token: tok,
      body: { version: await versionOf(c.id) },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const [event] = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM bookings.outbox_event WHERE aggregate_id = $1 AND type = 'bookings.booking.cancelled.v1'`,
      [c.id],
    );
    expect(event!.payload).toMatchObject({ previousStatus: 'confirmed' });
    await saga.deliverDecisions({ shuffle: true });
    expect(await releasesOf(c.id)).toEqual(['settled']);
    expect(await invoicesOf(c.id)).toEqual([expect.objectContaining({ status: 'paid', paid: '677000' })]);
    expect(await closureOf(c.id)).toEqual([]);
    await expectMoneyIdentities(h, a.tenantId, 'F2');
  });

  it('OQ-212 / F2: a held booking cancelled names previousStatus held and its reservation is released', async () => {
    const tok = await consumerFor('S-15');
    const c = await paidCheckout(tok, hall, 'S-15');
    expect((await webhook(c.delivery)).status).toBe(200);
    const cancelled = await h.req('post', `/properties/${P}/bookings/${c.id}/cancel`, {
      token: tok,
      body: { version: await versionOf(c.id) },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    await sagaConsumers(h).drain();
    expect(await releasesOf(c.id)).toEqual(['cancelled']);
    expect(await closureOf(c.id)).toEqual(['cancelled']);
    expect(await invoicesOf(c.id)).toEqual([]);
    expect(await usableOf('S-15')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'F2 held');
  });
});

/* ---------------- F9, F10, F11, F12 ---------------- */
describe('F9 / F10 / F11 / F12 over HTTP', () => {
  it('F9 / R19 / OQ-260: the booking invoice names its booking (view, list, invoice.posted.v1; source ad_hoc) and is not cancelled here (409 INVALID_STATE booking_invoice)', async () => {
    const tok = await consumerFor('S-16');
    const c = await paidCheckout(tok, hall, 'S-16');
    expect((await webhook(c.delivery)).status).toBe(200);
    await sagaConsumers(h).drain();
    const [inv] = await invoicesOf(c.id);
    const adm = await freshToken(h, a.admin);
    const view = await h.get(`/properties/${P}/invoices/${inv!.id}`, adm);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body).toMatchObject({ id: inv!.id, bookingId: c.id, source: 'ad_hoc' });
    expectDocumented('getInvoice', view, 'booking invoice view');
    expectShape('Invoice', view.body, 'booking invoice view');
    const list = await h.get(`/properties/${P}/invoices`, adm, { query: { accountId: view.body.accountId } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect((list.body.items as Record<string, unknown>[]).find((i) => i.id === inv!.id)).toMatchObject({
      bookingId: c.id,
    });
    const [posted] = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = 'receivables.invoice.posted.v1'`,
      [inv!.id],
    );
    expect(posted!.payload).toMatchObject({ bookingId: c.id });
    expect(posted!.payload.source).toBeUndefined();
    const cancel = await h.req('post', `/properties/${P}/invoices/${inv!.id}/cancel`, {
      token: adm,
      body: { reason: 'Synthetic', version: view.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect([cancel.status, cancel.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    expect(cancel.body.error?.details).toEqual([expect.objectContaining({ reason: 'booking_invoice' })]);
    expect((await invoicesOf(c.id))[0]).toMatchObject({ status: 'paid' });
    await expectMoneyIdentities(h, a.tenantId, 'F9');
  });

  it('OQ-256 / R18 / F10: a late payment of an expired staff-approval hold, slot free, waits for approval with its lot reserved; approved it is invoiced and paid', async () => {
    const tok = await consumerFor('S-17');
    const c = await paidCheckout(tok, approvalHall, 'S-17');
    const moved = await pastExpiry(c.id);
    const saga = sagaConsumers(h);
    try {
      await sweep();
      expect(await statusOf(c.id)).toBe('expired');
      expect((await webhook(c.delivery)).status).toBe(200);
      await saga.drain();
    } finally {
      h.clock.advanceMs(-moved);
    }
    expect(await statusOf(c.id)).toBe('pending_approval');
    expect(await decisionsOf(c.id)).toEqual([expect.objectContaining({ outcome: 'pending_approval', reason: null })]);
    expect(await liveReservations(c.id)).toBe(1);
    expect(await invoicesOf(c.id)).toEqual([]);
    const adm = await freshToken(h, a.admin);
    const approved = await h.post(`/properties/${P}/bookings/${c.id}/approve`, adm, { version: await versionOf(c.id) });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await saga.drain();
    expect(await invoicesOf(c.id)).toEqual([expect.objectContaining({ status: 'paid', total: '677000' })]);
    expect(await liveReservations(c.id)).toBe(0);
    await expectMoneyIdentities(h, a.tenantId, 'F10 approved');
  });

  it('OQ-256 / R18 / F10: rejected after a late payment, the reservation is released and the money is credit', async () => {
    const tok = await consumerFor('S-18');
    const c = await paidCheckout(tok, approvalHall, 'S-18');
    const moved = await pastExpiry(c.id);
    const saga = sagaConsumers(h);
    try {
      await sweep();
      expect((await webhook(c.delivery)).status).toBe(200);
      await saga.drain();
    } finally {
      h.clock.advanceMs(-moved);
    }
    expect(await statusOf(c.id)).toBe('pending_approval');
    const adm = await freshToken(h, a.admin);
    const rejected = await h.post(`/properties/${P}/bookings/${c.id}/reject`, adm, {
      version: await versionOf(c.id),
      reason: 'Synthetic rejection',
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    await saga.drain();
    expect(await liveReservations(c.id)).toBe(0);
    expect(await releasesOf(c.id)).toEqual(['rejected']);
    expect(await usableOf('S-18')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'F10 rejected');
  });

  it('OQ-261 / R20 / F12: the reversal of a confirmed booking writes payment-reversed.v1 with the flag; the ops alert stays', async () => {
    const tok = await consumerFor('S-19');
    const c = await paidCheckout(tok, hall, 'S-19');
    expect((await webhook(c.delivery)).status).toBe(200);
    const saga = sagaConsumers(h);
    await saga.drain();
    await reverseOnline(c.paymentId);
    await saga.drain();
    const [flag] = await sql<{ at: Date }>(h, `SELECT payment_reversed_at AS at FROM bookings.booking WHERE id = $1`, [
      c.id,
    ]);
    expect(flag!.at).not.toBeNull();
    const events = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM bookings.outbox_event WHERE aggregate_id = $1 AND type = 'bookings.booking.payment-reversed.v1'`,
      [c.id],
    );
    expect(events.map((e) => e.payload)).toEqual([
      { bookingId: c.id, paymentId: c.paymentId, amenityId: hall, occurredAt: new Date(flag!.at).toISOString() },
    ]);
    expect(saga.probe.alerts.filter((x) => x.name === 'booking_payment_reversed')).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'F12 reversal');
  });

  it('BKG-10 / F12: the payer of an unplaced payment is told once, from payment-unplaced.v1, however often it is delivered', async () => {
    const tok = await consumerFor('S-20');
    const other = await consumerFor('S-21');
    const c = await paidCheckout(tok, hall, 'S-20');
    const moved = await pastExpiry(c.id);
    const saga = sagaConsumers(h);
    try {
      expect((await hold(other, hall, 'S-21', 'online', c.slot)).res.status).toBe(201);
      expect((await webhook(c.delivery)).status).toBe(200);
      await saga.deliverPayments();
      expect(saga.probe.notices).toEqual([]);
      await saga.drain();
      await saga.drain();
    } finally {
      h.clock.advanceMs(-moved);
    }
    expect(saga.probe.notices.filter((n) => n.templateKey === 'booking.payment_unplaced')).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'F12 notice');
  });

  it('AMN-09 / mutant D7: a late payment for an amenity no longer active is unplaced slot_taken; the money is credit', async () => {
    const tok = await consumerFor('S-22');
    const amenity = await newAmenity({
      basis: 'per_slot',
      standard: '150000',
      deposit: '500000',
      chargeHeadId: head18,
    });
    const c = await paidCheckout(tok, amenity, 'S-22');
    const adm = await freshToken(h, a.admin);
    const moved = await pastExpiry(c.id);
    try {
      await sweep();
      const cur = await h.get(`/properties/${P}/amenities/${amenity}`, adm);
      const patched = await h.req('patch', `/properties/${P}/amenities/${amenity}`, {
        token: adm,
        body: { status: 'under_maintenance', version: cur.body.amenity.version },
      });
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
      expect((await webhook(c.delivery)).status).toBe(200);
      await sagaConsumers(h).drain();
    } finally {
      h.clock.advanceMs(-moved);
    }
    expect(await decisionsOf(c.id)).toEqual([expect.objectContaining({ outcome: 'unplaced', reason: 'slot_taken' })]);
    expect(await usableOf('S-22')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'D7');
  });
});

/* ---------------- F13: the guarded switch ---------------- */
describe('R14 / OQ-253 / F13 POST .../bookings/{bookingId}/payment-option', () => {
  it('R14: the booker switches a live hold online -> account_credit -> online; the snapshot is unchanged; the key replays', async () => {
    const tok = await consumerFor('S-23');
    const held = await hold(tok, hall, 'S-23');
    const before = await h.get(`/properties/${P}/bookings/${held.id}`, tok);
    const key = newKey(h);
    const r = await switchOption(tok, held.id, { paymentOption: 'account_credit', version: before.body.version }, key);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expectDocumented('switchBookingPaymentOption', r, 'switched booking');
    expectShape('Booking', r.body, 'switched booking');
    expect(r.body).toMatchObject({ paymentOption: 'account_credit', version: before.body.version + 1 });
    expect(r.body.total).toBe(before.body.total);
    expect(r.body.holdExpiresAt).toBe(before.body.holdExpiresAt);
    const replay = await switchOption(
      tok,
      held.id,
      { paymentOption: 'account_credit', version: before.body.version },
      key,
    );
    expect([replay.status, replay.body]).toEqual([200, r.body]);
    const reused = await switchOption(tok, held.id, { paymentOption: 'online', version: r.body.version }, key);
    expect([reused.status, reused.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const back = await switchOption(tok, held.id, { paymentOption: 'online', version: r.body.version });
    expect([back.status, back.body.paymentOption]).toEqual([200, 'online']);
    const o = await order(tok, held.id);
    expect(o.status, JSON.stringify(o.body)).toBe(201);
    const [audit] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE entity_id = $1 AND action = 'bookings.booking.payment_option_changed'`,
      [held.id],
    );
    expect(audit!.n).toBe('2');
  });

  it('R14: an online order (any state) or a credit reservation fixes the option: 409 INVALID_STATE payment_started; nothing changes', async () => {
    const tok = await consumerFor('S-24');
    const held = await hold(tok, hall, 'S-24');
    expect((await order(tok, held.id)).status).toBe(201);
    const r = await switchOption(tok, held.id, { paymentOption: 'account_credit', version: await versionOf(held.id) });
    expect([r.status, r.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    expect(r.body.error.details).toEqual([expect.objectContaining({ reason: 'payment_started' })]);
    const { tok: rich } = await creditedResident('S-25', 'S-26');
    const credit = await hold(rich, hall, 'S-25', 'account_credit');
    expect((await payFromCredit(rich, credit.id)).status).toBe(200);
    const after = await switchOption(rich, credit.id, { paymentOption: 'online', version: await versionOf(credit.id) });
    expect(after.status).toBe(409);
    expect(
      (await sql<{ o: string }>(h, `SELECT payment_option AS o FROM bookings.booking WHERE id = $1`, [credit.id]))[0]!
        .o,
    ).toBe('account_credit');
    await sagaConsumers(h).drain();
    await expectMoneyIdentities(h, a.tenantId, 'F13 refused');
  });

  it('R14 / BKG-04: a lapsed hold 409 HOLD_EXPIRED; a stale version 409 VERSION_CONFLICT; the same option 409 INVALID_STATE; a bad body 400; no key 400', async () => {
    const tok = await consumerFor('S-27');
    const held = await hold(tok, hall, 'S-27');
    const v = await versionOf(held.id);
    expect((await switchOption(tok, held.id, { paymentOption: 'online', version: v })).body.error?.code).toBe(
      'INVALID_STATE',
    );
    const stale = await switchOption(tok, held.id, { paymentOption: 'account_credit', version: v + 5 });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
    expect((await switchOption(tok, held.id, { paymentOption: 'offline', version: v })).status).toBe(400);
    expect((await switchOption(tok, held.id, { paymentOption: 'account_credit', version: v }, null)).status).toBe(400);
    const moved = await pastExpiry(held.id);
    try {
      const lapsed = await switchOption(tok, held.id, { paymentOption: 'account_credit', version: v });
      expect([lapsed.status, lapsed.body.error?.code]).toEqual([409, 'HOLD_EXPIRED']);
    } finally {
      h.clock.advanceMs(-moved);
    }
    expect(await versionOf(held.id)).toBe(v);
    await expectMoneyIdentities(h, a.tenantId, 'F13 refusals');
  });

  it('BR-ACC-01 / NFR-08: staff 403; another resident, another property and another tenant 404 with exactly one denial row each', async () => {
    const tok = await consumerFor('S-28');
    const held = await hold(tok, hall, 'S-28');
    const body = { paymentOption: 'account_credit', version: await versionOf(held.id) };
    const staff = await switchOption(await freshToken(h, a.admin), held.id, body);
    expect([staff.status, staff.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    const d0 = await denials(held.id);
    const neighbour = await switchOption(await consumerFor('S-29'), held.id, body);
    expect(neighbour.status).toBe(404);
    expect(await denials(held.id)).toBe(d0 + 1);
    const viaP2 = await switchOption(tok, held.id, body, newKey(h), a.p2);
    expect(viaP2.status).toBe(404);
    expect(await denials(held.id)).toBe(d0 + 2);
    const viaB = await switchOption(await freshToken(h, b.consumer), held.id, body, newKey(h), b.p1);
    expect(viaB.status).toBe(404);
    expect(await denials(held.id)).toBe(d0 + 3);
    expect(
      (await sql<{ o: string }>(h, `SELECT payment_option AS o FROM bookings.booking WHERE id = $1`, [held.id]))[0]!.o,
    ).toBe('online');
    await expectMoneyIdentities(h, a.tenantId, 'F13 isolation');
  });

  it('@concurrency R14: a switch racing the online order (10 runs): never a confirmation by the other option; a raced capture is credit (BR-MNY-04)', async () => {
    for (let i = 0; i < 10; i += 1) {
      const unit = `S-${30 + (i % 8)}`;
      const tok = await consumerFor(unit);
      const held = await hold(tok, hall, unit);
      const v = await versionOf(held.id);
      const [sw, o] = await Promise.all([
        switchOption(tok, held.id, { paymentOption: 'account_credit', version: v }),
        order(tok, held.id),
      ]);
      expect([200, 409]).toContain(sw.status);
      expect([201, 409]).toContain(o.status);
      expect(sw.status === 200 && o.status === 201 ? 'both' : 'one').toBeDefined();
      if (o.status === 201) {
        const paid = await gw().checkout(o.body.checkout.orderId as string);
        expect((await webhook(gw().webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).status).toBe(200);
      }
      await sagaConsumers(h).drain();
      const option = (
        await sql<{ o: string }>(h, `SELECT payment_option AS o FROM bookings.booking WHERE id = $1`, [held.id])
      )[0]!.o;
      const decisions = await decisionsOf(held.id);
      if (option === 'account_credit')
        expect(
          decisions.every((d) => d.outcome === 'unplaced'),
          JSON.stringify(decisions),
        ).toBe(true);
      else if (o.status === 201) expect(decisions.map((d) => d.outcome)).toEqual(['confirmed']);
      expect((await invoicesOf(held.id)).length).toBeLessThanOrEqual(1);
    }
    await expectMoneyIdentities(h, a.tenantId, 'F13 race');
  }, 300_000);
});

/* ---------------- F16: isolation and the approval amenity paid from credit ---------------- */
describe('F16 pay from credit: isolation with denial rows, the approval amenity, BR-MNY-04 after refusals', () => {
  it('NFR-08 (P4): a confirmed.v1 of tenant B naming a booking of tenant A posts nothing in A; pay-from-credit via another property and another tenant is 404 with one denial row each', async () => {
    const { tok } = await creditedResident('S-38', 'S-39');
    const held = await hold(tok, hall, 'S-38', 'account_credit');
    expect((await payFromCredit(tok, held.id)).status).toBe(200);
    const [conf] = await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM bookings.outbox_event WHERE type = 'bookings.booking.confirmed.v1' AND aggregate_id = $1`,
      [held.id],
    );
    const saga = sagaConsumers(h);
    const cross = await saga.settlement.handle({
      eventId: h.ids.next(),
      eventType: 'bookings.booking.confirmed.v1',
      tenantId: b.tenantId,
      propertyId: b.p1,
      payload: conf!.payload,
    });
    expect(cross).toBe('not_postable');
    expect(await invoicesOf(held.id)).toEqual([]);
    expect(await liveReservations(held.id)).toBe(1);
    await saga.drain();
    expect(await invoicesOf(held.id)).toEqual([expect.objectContaining({ status: 'paid' })]);
    const held2 = await hold(tok, hall, 'S-38', 'account_credit');
    const d0 = await denials(held2.id);
    const viaP2 = await payFromCredit(tok, held2.id, newKey(h), {}, a.p2);
    expect(viaP2.status).toBe(404);
    expect(await denials(held2.id)).toBe(d0 + 1);
    const viaB = await payFromCredit(await freshToken(h, b.consumer), held2.id, newKey(h), {}, b.p1);
    expect(viaB.status).toBe(404);
    expect(await denials(held2.id)).toBe(d0 + 2);
    expect(await statusOf(held2.id)).toBe('held');
    await expectMoneyIdentities(h, a.tenantId, 'P4');
  });

  it('OQ-213 / BKG-07: pay from credit on a staff-approval amenity waits for approval with the credit reserved; approved it is invoiced, another rejected releases the credit', async () => {
    const { tok } = await creditedResident('S-40', 'S-41', 2);
    const one = await hold(tok, approvalHall, 'S-40', 'account_credit');
    const two = await hold(tok, approvalHall, 'S-40', 'account_credit');
    for (const x of [one, two]) {
      const r = await payFromCredit(tok, x.id);
      expect([r.status, r.body.status]).toEqual([200, 'pending_approval']);
    }
    expect(await usableOf('S-40')).toBe(0n);
    const adm = await freshToken(h, a.admin);
    expect(
      (await h.post(`/properties/${P}/bookings/${one.id}/approve`, adm, { version: await versionOf(one.id) })).status,
    ).toBe(200);
    expect(
      (
        await h.post(`/properties/${P}/bookings/${two.id}/reject`, adm, {
          version: await versionOf(two.id),
          reason: 'Synthetic',
        })
      ).status,
    ).toBe(200);
    await sagaConsumers(h).drain();
    expect(await invoicesOf(one.id)).toEqual([expect.objectContaining({ status: 'paid' })]);
    expect(await invoicesOf(two.id)).toEqual([]);
    expect(await releasesOf(two.id)).toEqual(['rejected']);
    expect(await usableOf('S-40')).toBe(677_000n);
    await expectMoneyIdentities(h, a.tenantId, 'credit approval');
  });

  it('BR-MNY-04 after the refusals: 422 INSUFFICIENT_CREDIT, 409 INVALID_STATE, 403 staff and 404 neighbour leave every identity intact', async () => {
    const tok = await consumerFor('S-42');
    const credit = await hold(tok, hall, 'S-42', 'account_credit');
    expect((await payFromCredit(tok, credit.id)).body.error?.code).toBe('INSUFFICIENT_CREDIT');
    const online = await hold(tok, hall, 'S-42');
    expect((await payFromCredit(tok, online.id)).body.error?.code).toBe('INVALID_STATE');
    expect((await payFromCredit(await freshToken(h, a.admin), credit.id)).status).toBe(403);
    expect((await payFromCredit(await consumerFor('S-43'), credit.id)).status).toBe(404);
    expect(await reservedAtCapture(credit.id)).toBe(0);
    await expectMoneyIdentities(h, a.tenantId, 'refusals');
  });
});

describe('OQ-247 / F16 one live online order per booking', () => {
  it('@concurrency OQ-247: five first orders of one booking with different keys at once answer one payment; one payment row is kept', async () => {
    const tok = await consumerFor('S-44');
    const held = await hold(tok, hall, 'S-44');
    const rs = await Promise.all(Array.from({ length: 5 }, () => order(tok, held.id)));
    for (const r of rs) expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(new Set(rs.map((r) => r.body.paymentId as string)).size).toBe(1);
    const [n] = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment WHERE booking_reference = $1 AND purpose = 'booking'`,
      [held.id],
    );
    expect(n!.n).toBe('1');
    await expectMoneyIdentities(h, a.tenantId, 'OQ-247');
  });
});
