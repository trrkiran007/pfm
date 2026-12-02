import { randomBytes } from 'node:crypto';
import { BookingScheduledJobs } from '@propsquare/application-bookings';
import { TenantTxBookingJobsUnitOfWork } from '@propsquare/infrastructure-bookings';
import { withTenantTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { drainRunPosts } from './support/e2e-worker';
import { startHarness, type Harness } from './support/harness';
import { BANK, newGstin, newKey, sql } from './support/receivables-s2';
import { refundConsumers } from './support/refunds';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { expectMoneyIdentities, sagaConsumers } from './support/saga';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 6 over HTTP and PostgreSQL (BKG-06, OQ-214, OQ-215, OQ-210, OQ-211, OQ-216, OQ-259, OQ-81, BR-PAY-06, BR-PAY-07,
 * BR-BIL-05, BR-MNY-04, BR-MNY-05, BR-ACC-01, NFR-08, ADR-0006, ADR-0007). Staff book on behalf of a member:
 *
 * - offline (cash, bank transfer, UPI, demand draft): the booking confirms in the request; Receivables posts the payment as
 *   `success` for the booking with its receipt, the whole amount reserved, and the saga settles the booking invoice paid from it;
 *   a cheque is 400; a payment that would wait for an approval (front-desk cash above the limit, back-dated beyond the window) is
 *   422 BOOKING_PAYMENT_NEEDS_APPROVAL with nothing written (row counts);
 * - add to the next invoice: confirmed at once; the booking invoice is posted unpaid, due on the next recurring due date (invoice
 *   day 1 plus 15 days on the property's local dates), with free credit applied (BR-BIL-05); a cancellation refund settles its
 *   open balance first (OQ-210) and the member never owes more than the charge less the refund;
 * - consumers keep the interim refusal; permission and isolation with denial-row counts; replay and key reuse; BR-MNY-04 after
 *   every money case; `@concurrency` races (one exclusive slot, the hold expiry, a recurring run on the same account).
 * Every compared day comes from the injected clock (OQ-241, OQ-242), never the real date. Synthetic data only.
 */
let h: Harness;
let w: World;
const HOUR = 3_600_000;
const MINUTE = 60_000;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
/** Exclusive, per slot 1,500.00 + 18 per cent, deposit 5,000.00 (total 6,770.00), auto-confirm, open all day. */
let hall: string;
/** The same charge with tiers 48 h 100%, 24 h 50%, 6 h 25%, 0 h 0%. */
let tierHall: string;
/** The same charge on a staff-approval amenity. */
let approvalHall: string;
/** Per slot 20,000.00 + 18 per cent (23,600.00): above the default front-desk cash limit of 20,000.00 (BR-PAY-07). */
let bigHall: string;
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
const receiptsOf = (paymentId: string) =>
  sql<{ id: string; state: string; amount: string }>(
    h,
    `SELECT id::text AS id, state, amount_minor::text AS amount FROM receivables.receipt WHERE payment_id = $1`,
    [paymentId],
  );
const invoiceOf = async (bookingId: string) =>
  (
    await sql<{ id: string; status: string; total: string; paid: string; due: string; account: string }>(
      h,
      `SELECT id::text AS id, status, total_minor::text AS total, amount_paid_minor::text AS paid,
              to_char(due_date, 'YYYY-MM-DD') AS due, account_id::text AS account
         FROM receivables.invoice WHERE booking_reference = $1 ORDER BY created_at`,
      [bookingId],
    )
  )[0];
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

/**
 * OQ-215 / OQ-81: the next recurring due date by hand for the defaults (monthly, invoice day 1, 15 days): the 1st of the month
 * after the IST posting day (a posting on the 1st itself goes with the next month), plus 15 days.
 */
function expectedDue(today: string): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const next = new Date(Date.UTC(y, m, 1));
  next.setUTCDate(next.getUTCDate() + 15);
  return next.toISOString().slice(0, 10);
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
  const mobile = `+9198000061${String(10 + mobileSerial++).padStart(2, '0')}`;
  const name = `Slice Six Resident ${mobileSerial}`;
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
  const codes = Array.from({ length: 30 }, (_, i) => `S-${i + 1}`);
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
  bigHall = await newAmenity({ basis: 'per_slot', standard: '2000000', chargeHeadId: head18 });
  for (const code of codes) await consumerFor(code);
}, 1_200_000);

afterAll(async () => {
  await h?.close();
});

describe('BKG-06 / OQ-214 staff take the booking payment offline', () => {
  it.each([
    ['cash', 'S-1', 'frontDesk'],
    ['bank_transfer', 'S-2', 'admin'],
    ['upi', 'S-3', 'pm'],
    ['demand_draft', 'S-4', 'admin'],
  ] as const)(
    'BKG-06: %s (%s): confirmed in the request, the payment posted for the booking with its receipt, then the booking invoice paid from it',
    async (mode, unitCode, who) => {
      const token = who === 'admin' ? admin : await freshToken(h, a[who]);
      const { res } = await staffBook(token, hall, unitCode, farSlot(), 'offline', {
        ...offlineOf(mode),
        ...(mode === 'cash' ? {} : { reference: `REF-SYNTH-${unitCode}`, bankName: 'Synthetic Test Bank' }),
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body).toMatchObject({ status: 'confirmed', paymentOption: 'offline', createdByKind: 'staff' });
      const id = res.body.id as string;
      const [payment] = await paymentsOf(id);
      expect(payment).toMatchObject({
        channel: 'offline',
        mode,
        state: 'success',
        purpose: 'booking',
        amount: '677000',
      });
      expect(await receiptsOf(payment!.id)).toEqual([expect.objectContaining({ state: 'issued', amount: '677000' })]);
      expect(res.body.paymentRefs).toEqual({
        offlinePaymentId: payment!.id,
        receiptId: (await receiptsOf(payment!.id))[0]!.id,
        invoiceId: null,
      });
      await drainAll();
      const invoice = (await invoiceOf(id))!;
      expect(invoice).toMatchObject({ status: 'paid', total: '677000', paid: '677000' });
      expect(await liveReservations(id)).toBe(0);
      expect(await usableOf(unitCode)).toBe(0n);
      const read = await h.get(`/properties/${P}/bookings/${id}`, admin);
      expect(read.body.paymentRefs).toEqual({
        offlinePaymentId: payment!.id,
        receiptId: expect.any(String),
        invoiceId: invoice.id,
      });
      await expectMoneyIdentities(h, a.tenantId, `offline ${mode}`);
    },
    300_000,
  );

  it('OQ-214: a cheque is 400 VALIDATION_FAILED; nothing is written', async () => {
    const before = await writes();
    const { res } = await staffBook(admin, hall, 'S-5', farSlot(), 'offline', offlineOf('cheque'));
    expect([res.status, res.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(await writes()).toEqual(before);
  });

  it('BR-PAY-07 / OQ-214: front-desk cash above the property limit is 422 BOOKING_PAYMENT_NEEDS_APPROVAL; nothing is written', async () => {
    const fd = await freshToken(h, a.frontDesk);
    const before = await writes();
    const { res } = await staffBook(fd, bigHall, 'S-5', farSlot(), 'offline', offlineOf('cash', '2360000'));
    expect([res.status, res.body.error?.code]).toEqual([422, 'BOOKING_PAYMENT_NEEDS_APPROVAL']);
    expect(res.body.error.details).toEqual([{ approvals: ['cash_limit'] }]);
    expect(await writes()).toEqual(before);
  });

  it('BR-PAY-06 / OQ-214: a payment received 31 days back is 422 BOOKING_PAYMENT_NEEDS_APPROVAL; a future date is 400; nothing is written', async () => {
    const before = await writes();
    const back = await staffBook(admin, hall, 'S-5', farSlot(), 'offline', offlineOf('upi', '677000', istDay(-31)));
    expect([back.res.status, back.res.body.error?.code]).toEqual([422, 'BOOKING_PAYMENT_NEEDS_APPROVAL']);
    expect(back.res.body.error.details).toEqual([{ approvals: ['backdate'] }]);
    const future = await staffBook(admin, hall, 'S-5', farSlot(), 'offline', offlineOf('upi', '677000', istDay(1)));
    expect([future.res.status, future.res.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(await writes()).toEqual(before);
  });

  it('OQ-105: front desk paying a booking other than in cash is 403 FORBIDDEN; nothing is written', async () => {
    const fd = await freshToken(h, a.frontDesk);
    const before = await writes();
    const { res } = await staffBook(fd, hall, 'S-5', farSlot(), 'offline', offlineOf('upi'));
    expect([res.status, res.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    expect(await writes()).toEqual(before);
  });

  it('BKG-06: a part payment (an amount other than the total) is 400 on offline.amount; nothing is written', async () => {
    const before = await writes();
    const { res } = await staffBook(admin, hall, 'S-5', farSlot(), 'offline', offlineOf('cash', '600000'));
    expect([res.status, res.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'offline.amount' })]);
    expect(await writes()).toEqual(before);
  });

  it('BKG-06 / I3 staff rule: on an approval amenity the paid booking waits for approval (money reserved), then the approval settles the invoice paid', async () => {
    const { res } = await staffBook(admin, approvalHall, 'S-6', farSlot(), 'offline');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.status).toBe('pending_approval');
    const id = res.body.id as string;
    await drainAll();
    expect(await invoiceOf(id)).toBeUndefined();
    expect(await liveReservations(id)).toBe(1);
    const approved = await h.req('post', `/properties/${P}/bookings/${id}/approve`, {
      token: admin,
      body: { version: await versionOf(id) },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    await drainAll();
    expect(await invoiceOf(id)).toMatchObject({ status: 'paid', paid: '677000' });
    expect(await liveReservations(id)).toBe(0);
    await expectMoneyIdentities(h, a.tenantId, 'offline approval');
  });

  it('OQ-211 / BR-BKG-05: an offline-paid booking cancelled by staff refunds as account credit (no cash payout in I6)', async () => {
    const { res } = await staffBook(admin, hall, 'S-7', farSlot(), 'offline');
    const id = res.body.id as string;
    await drainAll();
    const cancelled = await h.req('post', `/properties/${P}/bookings/${id}/cancel`, {
      token: admin,
      body: { version: await versionOf(id), reason: 'Member asked' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.refund).toBe('677000');
    await drainAll();
    expect(await invoiceOf(id)).toMatchObject({ status: 'paid', paid: '677000' });
    expect(await usableOf('S-7')).toBe(677_000n);
    expect(await paymentsOf(id)).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'offline refund');
  });
});

describe('BKG-06 / OQ-215 staff add the fee to the next invoice', () => {
  it('OQ-215 / OQ-81: confirmed at once; the booking invoice posts unpaid, due on the next recurring due date', async () => {
    const pm = await freshToken(h, a.pm);
    const { res } = await staffBook(pm, hall, 'S-8', farSlot(), 'add_to_invoice');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ status: 'confirmed', paymentOption: 'add_to_invoice' });
    expect(res.body.paymentRefs).toEqual({ offlinePaymentId: null, receiptId: null, invoiceId: null });
    const id = res.body.id as string;
    expect(await paymentsOf(id)).toEqual([]);
    await drainAll();
    const invoice = (await invoiceOf(id))!;
    expect(invoice).toMatchObject({ status: 'posted', total: '677000', paid: '0', due: expectedDue(istDay()) });
    expect(await balanceOf('S-8')).toBe(677_000n);
    const read = await h.get(`/properties/${P}/bookings/${id}`, admin);
    expect(read.body.paymentRefs).toEqual({ offlinePaymentId: null, receiptId: null, invoiceId: invoice.id });
    const staffInvoice = await h.get(`/properties/${P}/invoices/${invoice.id}`, admin);
    expect(staffInvoice.body).toMatchObject({ source: 'ad_hoc', bookingId: id });
    await expectMoneyIdentities(h, a.tenantId, 'add to invoice');
  });

  it('BR-BIL-05 / OQ-215: free credit on the account is applied to the booking invoice as to any posted invoice', async () => {
    const first = await staffBook(admin, hall, 'S-9', farSlot(), 'add_to_invoice');
    await drainAll();
    const firstInvoice = (await invoiceOf(first.res.body.id as string))!;
    // An offline payment of the first invoice plus 2,000.00 leaves 2,000.00 of free credit on the account.
    const paid = await h.req('post', `/properties/${P}/payments/offline`, {
      token: admin,
      body: { accountId: firstInvoice.account, mode: 'cash', amountMinor: 877_000, paymentDate: istDay() },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(await usableOf('S-9')).toBe(200_000n);
    const second = await staffBook(admin, hall, 'S-9', farSlot(), 'add_to_invoice');
    expect(second.res.status, JSON.stringify(second.res.body)).toBe(201);
    await drainAll();
    expect(await invoiceOf(second.res.body.id as string)).toMatchObject({
      status: 'partially_paid',
      total: '677000',
      paid: '200000',
    });
    expect(await usableOf('S-9')).toBe(0n);
    expect(await balanceOf('S-9')).toBe(477_000n);
    await expectMoneyIdentities(h, a.tenantId, 'add to invoice with credit');
  });

  it.each([
    ['a 50% tier cancellation', 'S-10', 36, false, '588500', 88_500n],
    ['a property-initiated cancellation', 'S-11', 36, true, '677000', 0n],
  ] as const)(
    'OQ-210: %s of an unpaid add-to-invoice booking applies the refund to the open invoice first; the member owes the charge less the refund',
    async (_label, unitCode, hours, propertyInitiated, refund, owes) => {
      const { res } = await staffBook(admin, tierHall, unitCode, slotAhead(hours), 'add_to_invoice');
      const id = res.body.id as string;
      await drainAll();
      expect(await invoiceOf(id)).toMatchObject({ status: 'posted', paid: '0' });
      const cancelled = await h.req('post', `/properties/${P}/bookings/${id}/cancel`, {
        token: admin,
        body: {
          version: await versionOf(id),
          reason: 'Plans changed',
          ...(propertyInitiated ? { propertyInitiated } : {}),
        },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect(cancelled.body.refund).toBe(refund);
      await drainAll();
      const invoice = (await invoiceOf(id))!;
      expect(invoice.paid).toBe(refund);
      expect(invoice.status).toBe(owes === 0n ? 'paid' : 'partially_paid');
      expect(await balanceOf(unitCode)).toBe(owes);
      expect(await usableOf(unitCode)).toBe(0n);
      await expectMoneyIdentities(h, a.tenantId, `add to invoice ${_label}`);
    },
    300_000,
  );

  it('AMN-09 / OQ-210: a maintenance closure over an unpaid add-to-invoice booking settles its whole invoice from the refund; nothing is owed', async () => {
    const startsAt = farSlot();
    const { res } = await staffBook(admin, hall, 'S-12', startsAt, 'add_to_invoice');
    const id = res.body.id as string;
    await drainAll();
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
    expect(closed.body.cancelledBookingIds).toEqual([id]);
    await drainAll();
    expect(await invoiceOf(id)).toMatchObject({ status: 'paid', paid: '677000' });
    expect(await balanceOf('S-12')).toBe(0n);
    expect(await usableOf('S-12')).toBe(0n);
    await expectMoneyIdentities(h, a.tenantId, 'add to invoice closure');
  });

  it('OQ-244: an add-to-invoice booking rejected while pending approval refunds 0 and is never invoiced', async () => {
    const { res } = await staffBook(admin, approvalHall, 'S-13', farSlot(), 'add_to_invoice');
    expect(res.body.status).toBe('pending_approval');
    const id = res.body.id as string;
    const rejected = await h.req('post', `/properties/${P}/bookings/${id}/reject`, {
      token: admin,
      body: { version: await versionOf(id), reason: 'Hall needed by the committee' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.refund).toBe('0');
    await drainAll();
    expect(await invoiceOf(id)).toBeUndefined();
    expect(await balanceOf('S-13')).toBe(0n);
  });
});

describe('BKG-06 / BR-ACC-01 / NFR-08 who may book on behalf, replay and isolation', () => {
  it.each(['offline', 'add_to_invoice'] as const)(
    'OQ-40: a resident naming %s keeps the interim 422 PAID_BOOKING_NOT_AVAILABLE; nothing is written',
    async (option) => {
      const tok = await consumerFor('S-14');
      const body = { amenityId: hall, startsAt: [farSlot()], headCount: 1, unitId: units['S-14'] };
      const q = await quote(tok, body);
      const before = await writes();
      const res = await book(tok, { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: option });
      expect([res.status, res.body.error?.code]).toEqual([422, 'PAID_BOOKING_NOT_AVAILABLE']);
      expect(await writes()).toEqual(before);
    },
  );

  it('BR-ACC-01: an accountant and an auditor (booking read only) are 403; nothing is written', async () => {
    const before = await writes();
    for (const who of ['accountant', 'auditor'] as const) {
      const token = await freshToken(h, a[who]);
      const body = {
        amenityId: hall,
        startsAt: [farSlot()],
        headCount: 1,
        unitId: units['S-15'],
        memberId: await memberOf('S-15'),
        acceptedTermsHash: 'a'.repeat(64),
        paymentOption: 'offline',
        offline: offlineOf(),
      };
      const res = await book(token, body);
      expect([res.status, res.body.error?.code], who).toEqual([403, 'FORBIDDEN']);
    }
    expect(await writes()).toEqual(before);
  });

  it('@isolation NFR-08: staff of another property and of another tenant are 404 with one denial row each; nothing is written', async () => {
    const body = {
      amenityId: hall,
      startsAt: [farSlot()],
      headCount: 1,
      unitId: units['S-15'],
      memberId: await memberOf('S-15'),
      acceptedTermsHash: 'a'.repeat(64),
      paymentOption: 'add_to_invoice',
    };
    const before = await writes();
    const alphaBefore = await tenantDenials(a.tenantId);
    const pm2 = await freshToken(h, a.pm2);
    expect((await book(pm2, body)).status).toBe(404);
    expect(await tenantDenials(a.tenantId)).toBe(alphaBefore + 1);
    const betaBefore = await tenantDenials(b.tenantId);
    expect((await book(await freshToken(h, b.admin), body)).status).toBe(404);
    expect(await tenantDenials(b.tenantId)).toBe(betaBefore + 1);
    expect(await writes()).toEqual(before);
  });

  it("@isolation NFR-08: another tenant's staff and another property's staff read a staff booking as 404 with one denial row each", async () => {
    const { res } = await staffBook(admin, hall, 'S-16', farSlot(), 'offline');
    const id = res.body.id as string;
    const denials = async () =>
      Number(
        (
          await sql<{ n: string }>(
            h,
            `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND entity_id = $1`,
            [id],
          )
        )[0]!.n,
      );
    const before = await denials();
    expect((await h.get(`/properties/${P}/bookings/${id}`, await freshToken(h, b.admin))).status).toBe(404);
    expect((await h.get(`/properties/${a.p2}/bookings/${id}`, await freshToken(h, a.pm2))).status).toBe(404);
    expect(await denials()).toBe(before + 2);
    await drainAll();
  });

  it('ADR-0007: the same key and body answer the same booking with one payment; the same key with another body is 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const key = newKey(h);
    const first = await staffBook(admin, hall, 'S-17', farSlot(), 'offline', offlineOf(), key);
    expect(first.res.status, JSON.stringify(first.res.body)).toBe(201);
    const again = await book(admin, first.body, key);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body).toMatchObject({ id: first.res.body.id, status: 'confirmed' });
    expect(await paymentsOf(first.res.body.id as string)).toHaveLength(1);
    const other = await book(admin, { ...first.body, offline: offlineOf('upi') }, key);
    expect([other.status, other.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    expect(await paymentsOf(first.res.body.id as string)).toHaveLength(1);
    await drainAll();
    await expectMoneyIdentities(h, a.tenantId, 'replay');
  });
});

describe('BKG-06 @concurrency staff bookings racing', () => {
  it('@concurrency BR-BKG-01: two staff offline bookings on one exclusive slot: one confirms with its payment; the other is 409 and its money is never posted', async () => {
    const startsAt = farSlot();
    const fd = await freshToken(h, a.frontDesk);
    const [x, y] = await Promise.all([
      staffBook(admin, hall, 'S-18', startsAt, 'offline'),
      staffBook(fd, hall, 'S-19', startsAt, 'offline'),
    ]);
    const results = [x.res, y.res];
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(loser.body.error.code).toBe('BOOKING_SLOT_TAKEN');
    const winner = results.find((r) => r.status === 201)!;
    expect(await paymentsOf(winner.body.id as string)).toHaveLength(1);
    const slotPayments = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.payment p JOIN bookings.booking bk ON bk.id = p.booking_reference
        WHERE bk.amenity_id = $1 AND bk.starts_at = $2`,
      [hall, startsAt],
    );
    expect(slotPayments[0]!.n).toBe('1');
    await drainAll();
    await expectMoneyIdentities(h, a.tenantId, 'slot race');
  });

  it('@concurrency BR-BKG-03 / OQ-262: an offline record racing the hold expiry: each booking is confirmed once or its money credited once, never both, never lost', async () => {
    const settings = await h.get(`/properties/${P}/booking-settings`, admin);
    const patched = await h.patch(`/properties/${P}/booking-settings`, admin, {
      holdMinutes: 1,
      version: settings.body.version,
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const sweep = () =>
      withTenantTransaction(h.db.appPool, { tenantId: a.tenantId }, (tx) =>
        new BookingScheduledJobs({
          uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: SWEEP_KEK, ids: h.ids, clock: h.clock }),
          clock: h.clock,
          ids: h.ids,
          batchSize: 500,
        }).sweepStaleHoldBatch(a.tenantId),
      );
    const startedAt = h.clock.now();
    for (let i = 0; i < 6; i += 1) {
      const unitCode = `S-${20 + i}`;
      const token = await freshToken(h, a.admin);
      const [booked] = await Promise.all([
        staffBook(token, hall, unitCode, farSlot(), 'offline'),
        (async () => {
          await new Promise((r) => setTimeout(r, 20 * i));
          h.clock.advanceMs(70_000);
          await sweep();
        })(),
      ]);
      await drainAll();
      const id = booked.res.body.id as string | undefined;
      if (booked.res.status === 201) {
        expect(await statusOf(id!)).toBe('confirmed');
        expect(await invoiceOf(id!)).toMatchObject({ status: 'paid', paid: '677000' });
        expect(await usableOf(unitCode)).toBe(0n);
      } else {
        // The hold lapsed first: either nothing was taken (refused before recording) or the payment is credit, once.
        expect([409, 422]).toContain(booked.res.status);
        const ids = await sql<{ id: string }>(
          h,
          `SELECT id::text AS id FROM bookings.booking WHERE amenity_id = $1 AND unit_id = $2`,
          [hall, units[unitCode]],
        );
        for (const row of ids) {
          expect(await statusOf(row.id)).not.toBe('confirmed');
          expect(await invoiceOf(row.id)).toBeUndefined();
          expect(await liveReservations(row.id)).toBe(0);
          const taken = (await paymentsOf(row.id)).reduce((sum, p) => sum + BigInt(p.amount), 0n);
          expect(await usableOf(unitCode)).toBe(taken);
        }
      }
      await expectMoneyIdentities(h, a.tenantId, `expiry race ${i}`);
    }
    h.clock.setAt(new Date(startedAt.getTime() + 10 * MINUTE));
    const back = await h.get(`/properties/${P}/booking-settings`, await freshToken(h, a.admin));
    await h.patch(`/properties/${P}/booking-settings`, await freshToken(h, a.admin), {
      holdMinutes: 10,
      version: back.body.version,
    });
  }, 600_000);

  it('@concurrency BR-BIL-05 / BR-BIL-01: an add-to-invoice settlement racing a recurring invoice run on the same account never spends the credit twice', async () => {
    admin = await freshToken(h, a.admin);
    const head = await h.post(`/properties/${P}/charge-heads`, admin, {
      name: `S6 race head ${h.ids.next().slice(-6)}`,
      taxRateBp: 1800,
      hsnSac: '997212',
      ledgerCode: 'GL-4100',
      allocationPriority: 1,
    });
    expect(head.status, JSON.stringify(head.body)).toBe(201);
    const plan = await h.post(`/properties/${P}/fee-plans`, admin, {
      name: `S6 race plan ${h.ids.next().slice(-6)}`,
      cycle: 'monthly',
      lines: [{ kind: 'fixed', chargeHeadId: head.body.id, amountMinor: 50000 }],
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(201);
    const assigned = await h.post(`/properties/${P}/fee-plan-assignments`, admin, {
      feePlanId: plan.body.id,
      targetType: 'unit',
      targetId: units['S-30'],
    });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(201);
    // Free credit of 5,000.00 on the account: an add-to-invoice booking first creates it, then an overpayment.
    const first = await staffBook(admin, hall, 'S-30', farSlot(), 'add_to_invoice');
    await drainAll();
    const account = (await invoiceOf(first.res.body.id as string))!.account;
    const paid = await h.req('post', `/properties/${P}/payments/offline`, {
      token: admin,
      body: { accountId: account, mode: 'cash', amountMinor: 1_177_000, paymentDate: istDay() },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(await usableOf('S-30')).toBe(500_000n);
    const second = await staffBook(admin, hall, 'S-30', farSlot(), 'add_to_invoice');
    expect(second.res.status, JSON.stringify(second.res.body)).toBe(201);
    const run = await h.req('post', `/properties/${P}/invoice-runs`, {
      token: admin,
      body: { kind: 'recurring', period: `${istDay().slice(0, 7)}-01` },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const [posted] = await Promise.all([
      h.req('post', `/properties/${P}/invoice-runs/${run.body.id}/post`, {
        token: admin,
        body: { version: run.body.version },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      drainRunPosts(h, P),
      sagaConsumers(h).drain(),
    ]);
    expect([202, 200]).toContain(posted.status);
    await drainRunPosts(h, P);
    await drainAll();
    const applied = await sql<{ n: string }>(
      h,
      `SELECT COALESCE(sum(x.amount_minor), 0)::text AS n FROM receivables.credit_application x WHERE x.account_id = $1`,
      [account],
    );
    const lots = await sql<{ n: string }>(
      h,
      `SELECT COALESCE(sum(original_minor), 0)::text AS n FROM receivables.advance_credit WHERE account_id = $1`,
      [account],
    );
    expect(BigInt(applied[0]!.n)).toBeLessThanOrEqual(BigInt(lots[0]!.n));
    expect(await usableOf('S-30')).toBe(0n);
    const bookingInvoice = (await invoiceOf(second.res.body.id as string))!;
    expect(bookingInvoice.total).toBe('677000');
    const recurring = await sql<{ n: string; paid: string }>(
      h,
      `SELECT count(*)::text AS n, COALESCE(sum(amount_paid_minor), 0)::text AS paid FROM receivables.invoice
        WHERE account_id = $1 AND source = 'recurring'`,
      [account],
    );
    expect(recurring[0]!.n).toBe('1');
    expect(BigInt(bookingInvoice.paid) + BigInt(recurring[0]!.paid)).toBe(500_000n);
    await expectMoneyIdentities(h, a.tenantId, 'run race');
  }, 600_000);
});

describe('BKG-06 / NFR-08 the unpaid add-to-invoice invoice and the worker paths', () => {
  it('F9 (slice 4): an unpaid add-to-invoice booking invoice is still not cancelled through the ad-hoc route (409 INVALID_STATE booking_invoice)', async () => {
    const { res } = await staffBook(admin, hall, 'S-27', farSlot(), 'add_to_invoice');
    const id = res.body.id as string;
    await drainAll();
    const invoice = (await invoiceOf(id))!;
    const view = await h.get(`/properties/${P}/invoices/${invoice.id}`, admin);
    const cancel = await h.req('post', `/properties/${P}/invoices/${invoice.id}/cancel`, {
      token: admin,
      body: { reason: 'Synthetic', version: view.body.version },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect([cancel.status, cancel.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    expect(cancel.body.error?.details).toEqual([expect.objectContaining({ reason: 'booking_invoice' })]);
    expect(await invoiceOf(id)).toMatchObject({ status: 'posted', paid: '0' });
  });

  it("@isolation NFR-08: the worker's consumers and the ps_system hold sweep run in the event's tenant only: Beta's delivery of Alpha's booking changes nothing", async () => {
    const { res } = await staffBook(admin, hall, 'S-28', farSlot(), 'offline');
    const id = res.body.id as string;
    await drainAll();
    const before = await sql<{ status: string; version: number }>(
      h,
      `SELECT status, version FROM bookings.booking WHERE id = $1`,
      [id],
    );
    const saga = sagaConsumers(h);
    const [payment] = await paymentsOf(id);
    // A forged offline succeeded event for Alpha's booking under Beta's tenant: the booking is not found there (RLS).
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
        bookingId: id,
        channel: 'offline',
      },
    });
    expect(outcome).toBe('unplaced');
    // A forged confirmation for Alpha's booking under Beta's tenant: Beta has no snapshot of it; nothing is invoiced in Alpha.
    const settled = await saga.settlement.handle({
      eventId: h.ids.next(),
      eventType: 'bookings.booking.confirmed.v1',
      tenantId: b.tenantId,
      propertyId: b.p1,
      payload: {
        bookingId: id,
        accountId: h.ids.next(),
        paymentOption: 'add_to_invoice',
        taxRateBp: 1800,
        feeMinor: '150000',
        taxMinor: '27000',
        roundOffMinor: '0',
        depositMinor: '500000',
      },
    });
    expect(settled).toBe('not_postable');
    // The hold sweep under Beta's tenant expires nothing of Alpha's.
    await withTenantTransaction(h.db.appPool, { tenantId: b.tenantId }, (tx) =>
      new BookingScheduledJobs({
        uow: new TenantTxBookingJobsUnitOfWork(tx, { kek: SWEEP_KEK, ids: h.ids, clock: h.clock }),
        clock: h.clock,
        ids: h.ids,
        batchSize: 500,
      }).sweepStaleHoldBatch(b.tenantId),
    );
    expect(
      await sql<{ status: string; version: number }>(h, `SELECT status, version FROM bookings.booking WHERE id = $1`, [
        id,
      ]),
    ).toEqual(before);
    expect(await paymentsOf(id)).toEqual([payment]);
    expect((await invoiceOf(id))!.status).toBe('paid');
    await expectMoneyIdentities(h, a.tenantId, 'worker isolation');
  });
});
