import type { FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { depositConsumers } from './support/deposits';
import { DEVICE, startHarness, type Harness } from './support/harness';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { denialRows } from './support/receivables-s3';
import { refundConsumers } from './support/refunds';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { expectMoneyIdentities, sagaConsumers } from './support/saga';
import {
  acceptInviteRaw,
  buildWorld,
  freshToken,
  lastCode,
  switchTo,
  type TenantWorld,
  type World,
} from './support/world';

/**
 * I6 slice 8 over HTTP and PostgreSQL (BKG-12, BKG-10, BR-BKG-09, BKG-11, OQ-220, OQ-221, OQ-225, R13, R32 / OQ-294, ADR-0007,
 * ADR-0014, BR-MNY-04, BR-ACC-01, NFR-08). Staff decide the deposit of an ended paid booking once, behind the P1 flag
 * `bkg.deposit_release`, and the worker's consumers (driven here as the worker drives them) credit the released part as a
 * `deposit_release` lot naming the booking invoice, applied first to what the invoice still owes and never more than the deposit
 * received (R13): in full, in part with a reason, forfeited; refusals (no reason, over-release, before the end, cancelled,
 * rejected, decided); the flag off (route 404, the system sweep releases in full after the end on the injected clock); a paid
 * no-show; an add-to-invoice booking whose invoice is unpaid; a payment reversed after the release; `/me` never shows the reason;
 * isolation with denial rows; idempotent replay; races (`@concurrency`). BR-MNY-04 after every money case. Synthetic data only.
 */
/** NFR-13: the alerts the receivables services raise (ids only), captured through the harness's gateway monitor. */
const alerts: { name: string; attrs: Readonly<Record<string, string>> }[] = [];
const gatewayMonitor = {
  count: () => undefined,
  alert: (name: string, attrs: Readonly<Record<string, string>>) => void alerts.push({ name, attrs }),
};
const alertsNamed = (name: string) => alerts.filter((x) => x.name === name).map((x) => x.attrs);

let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let credentialId: string;
/** Exclusive, per slot 1,500.00 + 18 per cent, deposit 5,000.00 (total 6,770.00), auto-confirm, open all day. */
let hall: string;
/** The same charge on a staff-approval amenity. */
let approvalHall: string;
const units: Record<string, string> = {};
const mobiles: Record<string, string> = {};
const KEY_ID = 'rzp_test_SYNTHS80802';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S8-0802';
const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 24 * HOUR;
const ALL_DAY = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '00:00', closes: '24:00' }));

/** The latest slot handed out: every booking of this file takes its own hour of the one hall (no slot is shared). */
let lastSlot = 0;
/** The start of the first whole property-local (IST) hour at least `hours` from the harness clock, after every slot used. */
const slotAhead = (hours: number) => {
  const ist = h.clock.now().getTime() + hours * HOUR + 330 * MINUTE;
  let at = Math.ceil(ist / HOUR) * HOUR - 330 * MINUTE;
  while (at <= lastSlot) at += HOUR;
  lastSlot = at;
  return new Date(at).toISOString();
};
const gw = () => h.built.paymentGateway as unknown as FakePaymentGateway;
/** The platform admin signs in again at the current (injected) clock (OQ-242) and sets a tenant's feature flag. */
const setFlag = async (key: string, enabled: boolean, tenantId = a.tenantId) => {
  const platform = await switchTo(h, await freshToken(h, w.platform), { scope: 'platform' });
  const res = await h.put('/platform/feature-flags', platform, { key, enabled, tenantId });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const webhook = (d: { rawBody: Uint8Array; signature: string | null; eventId: string | null }) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (d.signature !== null) headers['x-razorpay-signature'] = d.signature;
  if (d.eventId !== null) headers['x-razorpay-event-id'] = d.eventId;
  return h
    .req('post', `/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`, { headers })
    .send(Buffer.from(d.rawBody).toString('utf8'));
};
const release = (token: string, bookingId: string, body: Record<string, unknown>, key = newKey(h), propertyId = P) =>
  h.req('post', `/properties/${propertyId}/bookings/${bookingId}/deposit-release`, {
    token,
    body,
    headers: { 'Idempotency-Key': key },
  });
const versionOf = async (bookingId: string) =>
  (await sql<{ version: number }>(h, `SELECT version FROM bookings.booking WHERE id = $1`, [bookingId]))[0]!.version;
const invoiceOf = async (bookingId: string) =>
  (
    await sql<{ id: string; status: string; paid: string; total: string }>(
      h,
      `SELECT id::text AS id, status, amount_paid_minor::text AS paid, total_minor::text AS total
         FROM receivables.invoice WHERE booking_reference = $1 ORDER BY created_at`,
      [bookingId],
    )
  )[0];
const decisionsOf = (bookingId: string) =>
  sql<{ state: string; held: string; released: string; deducted: string; by: string; reason: string | null }>(
    h,
    `SELECT state, held_minor::text AS held, released_minor::text AS released, deducted_minor::text AS deducted,
            decided_by AS by, reason FROM bookings.booking_deposit WHERE booking_id = $1`,
    [bookingId],
  );
const releasedEventsOf = async (bookingId: string) =>
  (
    await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM bookings.outbox_event WHERE type = 'bookings.deposit.released.v1' AND aggregate_id = $1`,
      [bookingId],
    )
  ).map((r) => r.payload);
const depositLotsOf = (bookingId: string) =>
  sql<{ id: string; original: string }>(
    h,
    `SELECT c.id::text AS id, c.original_minor::text AS original FROM receivables.advance_credit c
       JOIN receivables.invoice i ON i.id = c.ref_id
      WHERE c.origin = 'deposit_release' AND i.booking_reference = $1`,
    [bookingId],
  );
const depositLedgerOf = (bookingId: string) =>
  sql<{ advance: string }>(
    h,
    `SELECT e.advance_delta::text AS advance FROM receivables.ledger_entry e
       JOIN receivables.advance_credit c ON c.id = e.ref_id
       JOIN receivables.invoice i ON i.id = c.ref_id
      WHERE e.entry_type = 'deposit_released' AND i.booking_reference = $1`,
    [bookingId],
  );
const creditedOf = async (bookingId: string) =>
  (
    await sql<{ payload: Record<string, unknown> }>(
      h,
      `SELECT payload FROM receivables.outbox_event WHERE type = 'receivables.booking-refund.credited.v1'
          AND payload->>'bookingId' = $1 AND payload->>'origin' = 'deposit_release'`,
      [bookingId],
    )
  ).map((r) => r.payload);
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
const memberOf = async (unitCode: string) =>
  (
    await sql<{ member_id: string }>(
      h,
      `SELECT member_id::text AS member_id FROM residency.occupancy WHERE unit_id = $1 ORDER BY created_at LIMIT 1`,
      [units[unitCode]],
    )
  )[0]!.member_id;

/** The residents of the units D-1 to D-36 (synthetic mobiles), invited and accepted once in `beforeAll` at the start clock. */
async function inviteResidents(codes: readonly string[]) {
  const since = new Date(h.clock.now().getTime() - 30 * DAY).toISOString().slice(0, 10);
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const rows = codes.map((code, i) => {
    mobiles[code] = `+9198000082${String(10 + i).padStart(2, '0')}`;
    return `Slice Eight Resident ${i + 1},${mobiles[code]},,en,,${code},owner,${since},,no`;
  });
  const imported = await csvPost(
    h,
    `/properties/${P}/members/import?invite=true`,
    admin,
    [header, ...rows].join('\r\n') + '\r\n',
  );
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);
  await drainMemberInvitations(h);
  for (const [i, code] of codes.entries()) {
    const accepted = await acceptInviteRaw(h, mobiles[code]!, { displayName: `Slice Eight Resident ${i + 1}` });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  }
}
/** The unit's resident (invited in `beforeAll`), signed in at the current clock (OQ-242). */
const consumerFor = (unitCode: string) => consumer(unitCode);

/** OQ-242: the resident signs in again (mobile OTP) at the current clock and enters the property. */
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

/** OQ-241 / OQ-242: moves the clock forward to `at` and signs the admin in again there. */
async function moveTo(at: Date) {
  if (at.getTime() > h.clock.now().getTime()) h.clock.setAt(at);
  admin = await freshToken(h, a.admin);
}
/** The injected clock one minute past the end of a one-hour slot starting at `startsAt`. */
const pastEnd = (startsAt: string) => moveTo(new Date(new Date(startsAt).getTime() + HOUR + MINUTE));

/** A resident's paid online booking of `amenityId` at `startsAt`, captured by the fake gateway and settled by the saga. */
async function paidBooking(token: string, unitCode: string, startsAt: string, amenityId = hall) {
  const body = { amenityId, startsAt: [startsAt], headCount: 1, unitId: units[unitCode] };
  const q = await h.req('post', `/properties/${P}/bookings/quote`, { token, body });
  expect(q.status, JSON.stringify(q.body)).toBe(200);
  const res = await h.req('post', `/properties/${P}/bookings`, {
    token,
    body: { ...body, acceptedTermsHash: q.body.termsHash, paymentOption: 'online' },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const o = await h.req('post', `/properties/${P}/bookings/${id}/payment-order`, {
    token,
    body: {},
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(o.status, JSON.stringify(o.body)).toBe(201);
  const paid = await gw().checkout(o.body.checkout.orderId as string);
  expect((await webhook(gw().webhook('payment.captured', paid.payment, WEBHOOK_SECRET))).status).toBe(200);
  await sagaConsumers(h).drain();
  return { id, paymentId: o.body.paymentId as string };
}

/**
 * A resident's paid booking that has ended (the clock moved past its end); answers it, a fresh front-desk token and a fresh
 * property-manager token (OQ-299: only the manager and the tenant admin deduct or forfeit).
 */
async function endedPaidBooking(unitCode: string) {
  const tok = await consumerFor(unitCode);
  const startsAt = slotAhead(3);
  const booking = await paidBooking(tok, unitCode, startsAt);
  expect(await invoiceOf(booking.id)).toMatchObject({ status: 'paid', paid: '677000' });
  await pastEnd(startsAt);
  return { ...booking, startsAt, desk: await freshToken(h, a.frontDesk), pm: await freshToken(h, a.pm) };
}

/** Drains the deposit consumers (twice: a release not yet settled is retried) and the notices. */
async function drainDeposits(d = depositConsumers(h)) {
  await sagaConsumers(h).drain();
  const first = await d.deliverReleases();
  await d.deliverReleases();
  await d.deliverNotices();
  return { d, first };
}

beforeAll(async () => {
  h = await startHarness({ gatewayMonitor });
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower D' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const codes = Array.from({ length: 40 }, (_, i) => `D-${i + 1}`);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...codes.map((c) => `${c},Flat,Tower D,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  await inviteResidents(Array.from({ length: 36 }, (_, i) => `D-${i + 1}`));
  const entityId = (
    await expectStatus(
      await h.req('post', `/properties/${P}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Slice Eight Deposit Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: KEY_ID, keySecret: 'SYNTH-KEY-SECRET-S8-0802', webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  const head = await h.post(`/properties/${P}/charge-heads`, admin, {
    name: 'Amenity booking D8',
    taxRateBp: 1800,
    hsnSac: '999652',
    ledgerCode: 'GL-4400',
    allocationPriority: 980,
  });
  expect(head.status, JSON.stringify(head.body)).toBe(201);
  const price = { basis: 'per_slot', standard: '150000', deposit: '500000', chargeHeadId: head.body.id };
  const newAmenity = async (extra: Record<string, unknown> = {}) => {
    const amenity = await h.post(`/properties/${P}/amenities`, admin, {
      name: `Hall D8 ${h.ids.next().slice(-6)}`,
      category: 'Hall',
      mode: 'exclusive',
      ...extra,
    });
    expect(amenity.status, JSON.stringify(amenity.body)).toBe(201);
    const id = amenity.body.id as string;
    const base = `/properties/${P}/amenities/${id}`;
    expect((await putAmenityWrite(h, `${base}/schedule`, admin, { windows: ALL_DAY })).status).toBe(200);
    const priced = await putAmenityWrite(h, `${base}/price-rules`, admin, price);
    expect(priced.status, JSON.stringify(priced.body)).toBe(200);
    return id;
  };
  hall = await newAmenity();
  approvalHall = await newAmenity({ approvalMode: 'staff_approval' });
  await setFlag('bkg.deposit_release', true);
  await setFlag('bkg.attendance', true);
}, 900_000);

afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

describe('BKG-12 / OQ-220 staff release the deposit of an ended paid booking', () => {
  it('BKG-12 / R13 / BKG-10: a release in full is a deposit_release lot of the deposit on the paid invoice (free credit), its ledger row, credited.v1 and the member notice; the booking version is unchanged', async () => {
    const { id, desk } = await endedPaidBooking('D-1');
    const version = await versionOf(id);
    const res = await release(desk, id, { version, released: '500000' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ id, version, deposit: '500000', fee: '150000' });
    expect(res.body.depositRelease).toMatchObject({
      state: 'released',
      held: '500000',
      released: '500000',
      deducted: '0',
      decidedBy: 'staff',
      reason: null,
    });
    expect(await versionOf(id)).toBe(version);
    expect(await decisionsOf(id)).toEqual([
      { state: 'released', held: '500000', released: '500000', deducted: '0', by: 'staff', reason: null },
    ]);
    expect(await releasedEventsOf(id)).toEqual([
      expect.objectContaining({ bookingId: id, state: 'released', releasedMinor: '500000', decidedBy: 'staff' }),
    ]);
    const { d, first } = await drainDeposits();
    expect(first.outcomes).toContain('credited');
    expect((await depositLotsOf(id)).map((l) => l.original)).toEqual(['500000']);
    expect(await depositLedgerOf(id)).toEqual([{ advance: '500000' }]);
    expect(await creditedOf(id)).toEqual([
      expect.objectContaining({ requestedMinor: '500000', creditedMinor: '500000', appliedMinor: '0' }),
    ]);
    expect(await invoiceOf(id)).toMatchObject({ status: 'paid', paid: '677000' });
    expect(await usableOf('D-1')).toBe(500_000n);
    expect(d.notices.filter((n) => n.templateKey === 'booking.deposit_released')).toEqual([
      {
        templateKey: 'booking.deposit_released',
        memberId: await memberOf('D-1'),
        // R23 / OQ-370: the release notice carries held, deducted and credited (decided by the real intake, R25 M1).
        data: expect.objectContaining({ heldMinor: '500000', deductedMinor: '0', creditedMinor: '500000' }),
      },
    ]);
    // Redelivery changes nothing (inbox and the one-lot-per-invoice index).
    expect((await d.deliverReleases()).outcomes).toEqual(expect.arrayContaining(['duplicate']));
    expect(await depositLotsOf(id)).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'released in full');
  });

  it('BKG-12 / ADR-0014: a part release keeps the rest with its reason (staff see it; the member and /me never do; the audit holds its length only)', async () => {
    const { id, pm } = await endedPaidBooking('D-2');
    const res = await release(pm, id, {
      version: await versionOf(id),
      released: '350000',
      reason: '  Broken chair  ',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.depositRelease).toMatchObject({
      state: 'partially_released',
      released: '350000',
      deducted: '150000',
      reason: 'Broken chair',
    });
    await drainDeposits();
    expect((await depositLotsOf(id)).map((l) => l.original)).toEqual(['350000']);
    expect(await usableOf('D-2')).toBe(350_000n);
    const staff = await h.get(`/properties/${P}/bookings/${id}`, admin);
    expect(staff.body.depositRelease).toMatchObject({ state: 'partially_released', reason: 'Broken chair' });
    const tok = await consumer('D-2');
    const own = await h.get(`/properties/${P}/bookings/${id}`, tok);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.depositRelease).toMatchObject({ state: 'partially_released', released: '350000' });
    expect('reason' in own.body.depositRelease).toBe(false);
    const me = await h.get(`/me/bookings/${id}?propertyId=${P}`, tok);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body.depositRelease).toMatchObject({ state: 'partially_released', deducted: '150000' });
    expect('reason' in me.body.depositRelease).toBe(false);
    const list = await h.get(`/me/bookings?when=past&propertyId=${P}`, tok);
    const mine = (list.body.items as Record<string, unknown>[]).find((x) => x.id === id)!;
    expect(mine.depositRelease).toBeDefined();
    expect(JSON.stringify(mine)).not.toContain('Broken chair');
    const audit = await sql<{ after: Record<string, unknown> }>(
      h,
      `SELECT after FROM audit.audit_log WHERE action = 'bookings.deposit.released' AND entity_id IN
         (SELECT id FROM bookings.booking_deposit WHERE booking_id = $1)`,
      [id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.after).toMatchObject({ reasonLength: 12 });
    const words = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM audit.audit_log WHERE after::text LIKE '%Broken chair%' OR before::text LIKE '%Broken chair%'`,
    );
    expect(words[0]!.n).toBe('0');
    await expectMoneyIdentities(h, a.tenantId, 'part release');
  });

  it("BKG-12 / API-08 (ct m4): the staff list and the resident's /me list show the decided state after a decision (one batched read), the reason on the staff list only", async () => {
    const { id, pm } = await endedPaidBooking('D-24');
    const res = await release(pm, id, { version: await versionOf(id), released: '350000', reason: 'Scuffs' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const decided = {
      state: 'partially_released',
      held: '500000',
      released: '350000',
      deducted: '150000',
      decidedBy: 'staff',
      decidedAt: res.body.depositRelease.decidedAt,
    };
    const staff = await h.req('get', `/properties/${P}/bookings`, {
      token: admin,
      query: { memberId: await memberOf('D-24'), limit: 200 },
    });
    expect(staff.status, JSON.stringify(staff.body)).toBe(200);
    const row = (staff.body.items as Record<string, unknown>[]).find((x) => x.id === id)!;
    expect(row.depositRelease).toEqual({ ...decided, reason: 'Scuffs' });
    const tok = await consumer('D-24');
    const me = await h.get(`/me/bookings?when=past&propertyId=${P}`, tok);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    const mine = (me.body.items as Record<string, unknown>[]).find((x) => x.id === id)!;
    expect(mine.depositRelease).toEqual(decided);
  });

  it('BKG-12 / BKG-10: a forfeiture (released 0 with a reason) credits nothing; the member is told it was forfeited', async () => {
    const { id, pm } = await endedPaidBooking('D-3');
    const res = await release(pm, id, { version: await versionOf(id), released: '0', reason: 'Hall damaged' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.depositRelease).toMatchObject({ state: 'forfeited', released: '0', deducted: '500000' });
    const { d, first } = await drainDeposits();
    expect(first.outcomes).toContain('forfeited');
    expect(await depositLotsOf(id)).toEqual([]);
    expect(await creditedOf(id)).toEqual([]);
    expect(await usableOf('D-3')).toBe(0n);
    expect(await invoiceOf(id)).toMatchObject({ status: 'paid', paid: '677000' });
    expect(d.notices.filter((n) => n.templateKey === 'booking.deposit_forfeited')).toEqual([
      {
        templateKey: 'booking.deposit_forfeited',
        memberId: await memberOf('D-3'),
        // R23 / OQ-370 (A15): the forfeiture notice carries the credited amount too (0 when all is forfeited).
        data: { bookingId: id, heldMinor: '500000', deductedMinor: '500000', creditedMinor: '0' },
      },
    ]);
    await expectMoneyIdentities(h, a.tenantId, 'forfeited');
  });

  it('BKG-12: a deduction without a reason is 400 VALIDATION_FAILED; more than held is 422 DEPOSIT_RELEASE_EXCEEDS_HELD; a malformed amount is 400; nothing is written', async () => {
    const { id, desk } = await endedPaidBooking('D-4');
    const version = await versionOf(id);
    for (const body of [
      { version, released: '350000' },
      { version, released: '350000', reason: '   ' },
      { version, released: '0' },
    ]) {
      const r = await release(desk, id, body);
      expect([r.status, r.body.error?.code], JSON.stringify(body)).toEqual([400, 'VALIDATION_FAILED']);
    }
    const over = await release(desk, id, { version, released: '500001' });
    expect([over.status, over.body.error?.code]).toEqual([422, 'DEPOSIT_RELEASE_EXCEEDS_HELD']);
    for (const body of [{ version, released: '-1' }, { version, released: 5 }, { version }]) {
      const r = await release(desk, id, body);
      expect([r.status, r.body.error?.code], JSON.stringify(body)).toEqual([400, 'VALIDATION_FAILED']);
    }
    const stale = await release(desk, id, { version: version + 1, released: '500000' });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'VERSION_CONFLICT']);
    expect(await decisionsOf(id)).toEqual([]);
    expect(await releasedEventsOf(id)).toEqual([]);
  });

  it('BKG-12: before the end, cancelled and rejected bookings are 409 INVALID_STATE (their deposit was refunded or is still in use)', async () => {
    const tok = await consumerFor('D-5');
    const future = await paidBooking(tok, 'D-5', slotAhead(5));
    const cancelled = await paidBooking(tok, 'D-5', slotAhead(7));
    const c = await h.req('post', `/properties/${P}/bookings/${cancelled.id}/cancel`, {
      token: tok,
      body: { version: await versionOf(cancelled.id), reason: 'Plans changed' },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    const pending = await paidBooking(tok, 'D-5', slotAhead(9), approvalHall);
    const rej = await h.req('post', `/properties/${P}/bookings/${pending.id}/reject`, {
      token: admin,
      body: { version: await versionOf(pending.id), reason: 'Hall reserved for repairs' },
    });
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    const desk = await freshToken(h, a.frontDesk);
    const early = await release(desk, future.id, { version: await versionOf(future.id), released: '500000' });
    expect([early.status, early.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    // Past the end of all three: the cancelled and the rejected bookings still refuse (their deposit went back with the refund).
    await moveTo(new Date(h.clock.now().getTime() + 12 * HOUR));
    const desk2 = await freshToken(h, a.frontDesk);
    for (const x of [cancelled.id, pending.id]) {
      const r = await release(desk2, x, { version: await versionOf(x), released: '500000' });
      expect([r.status, r.body.error?.code], x).toEqual([409, 'INVALID_STATE']);
      const read = await h.get(`/properties/${P}/bookings/${x}`, admin);
      expect(read.body.depositRelease).toMatchObject({ state: 'refunded', released: null });
    }
    expect(await decisionsOf(cancelled.id)).toEqual([]);
    expect(await decisionsOf(pending.id)).toEqual([]);
    expect((await release(desk2, future.id, { version: await versionOf(future.id), released: '500000' })).status).toBe(
      200,
    );
    await drainDeposits();
    const r = refundConsumers(h);
    await r.deliverRefunds();
    await sagaConsumers(h).drain();
    await expectMoneyIdentities(h, a.tenantId, 'refused states');
  });

  it('ADR-0007 / OQ-220: the same key answers the first decision (one row, one event); another body with it is 422 IDEMPOTENCY_KEY_REUSED; another key is 409 INVALID_STATE (decided once)', async () => {
    const { id, pm } = await endedPaidBooking('D-6');
    const version = await versionOf(id);
    const key = newKey(h);
    const first = await release(pm, id, { version, released: '400000', reason: 'Stains' }, key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const again = await release(pm, id, { version, released: '400000', reason: 'Stains' }, key);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    const reused = await release(pm, id, { version, released: '500000' }, key);
    expect([reused.status, reused.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const second = await release(pm, id, { version, released: '500000' });
    expect([second.status, second.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    expect(await decisionsOf(id)).toHaveLength(1);
    expect(await releasedEventsOf(id)).toHaveLength(1);
    await drainDeposits();
    expect((await depositLotsOf(id)).map((l) => l.original)).toEqual(['400000']);
    await expectMoneyIdentities(h, a.tenantId, 'replayed');
  });

  it('BKG-12 / BR-ACC-01: property managers and the tenant admin may release; the resident, the accountant and the auditor are 403 FORBIDDEN', async () => {
    const { id } = await endedPaidBooking('D-7');
    const version = await versionOf(id);
    const tok = await consumer('D-7');
    for (const token of [tok, await freshToken(h, a.accountant), await freshToken(h, a.auditor)]) {
      const r = await release(token, id, { version, released: '500000' });
      expect([r.status, r.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    }
    expect(await decisionsOf(id)).toEqual([]);
    const pm = await release(await freshToken(h, a.pm), id, { version, released: '500000' });
    expect(pm.status, JSON.stringify(pm.body)).toBe(200);
    await drainDeposits();
    await expectMoneyIdentities(h, a.tenantId, 'manager release');
  });

  it('OQ-299 (R34): front desk may release in full only; its deduction or forfeiture is 403 FORBIDDEN and writes nothing; the manager and the tenant admin may deduct', async () => {
    const { id, desk, pm } = await endedPaidBooking('D-18');
    const version = await versionOf(id);
    for (const body of [
      { version, released: '350000', reason: 'Broken chair' },
      { version, released: '0', reason: 'Hall damaged' },
    ]) {
      const r = await release(desk, id, body);
      expect([r.status, r.body.error?.code], JSON.stringify(body)).toEqual([403, 'FORBIDDEN']);
      expect(r.body.error?.details).toEqual([{ permission: 'booking.deposit_deduction:update' }]);
    }
    expect(await decisionsOf(id)).toEqual([]);
    expect(await releasedEventsOf(id)).toEqual([]);
    const byPm = await release(pm, id, { version, released: '350000', reason: 'Broken chair' });
    expect(byPm.status, JSON.stringify(byPm.body)).toBe(200);
    const other = await endedPaidBooking('D-19');
    const byAdmin = await release(admin, other.id, {
      version: await versionOf(other.id),
      released: '0',
      reason: 'Hall damaged',
    });
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
    const full = await endedPaidBooking('D-20');
    const byDesk = await release(full.desk, full.id, { version: await versionOf(full.id), released: '500000' });
    expect(byDesk.status, JSON.stringify(byDesk.body)).toBe(200);
    await drainDeposits();
    await expectMoneyIdentities(h, a.tenantId, 'OQ-299 roles');
  });
});

describe('OQ-220 / Q-12 the flag bkg.deposit_release off', () => {
  it('OQ-220: off, the route is 404 FEATURE_DISABLED naming the flag; the system sweep releases in full only after the end (injected clock); turning it on never decides again', async () => {
    const tok = await consumerFor('D-8');
    const startsAt = slotAhead(3);
    const { id } = await paidBooking(tok, 'D-8', startsAt);
    await setFlag('bkg.deposit_release', false);
    try {
      const desk = await freshToken(h, a.frontDesk);
      const off = await release(desk, id, { version: await versionOf(id), released: '500000' });
      expect([off.status, off.body.error?.code]).toEqual([404, 'FEATURE_DISABLED']);
      expect(off.body.error?.details).toEqual([{ flag: 'bkg.deposit_release' }]);
      const d = depositConsumers(h);
      const end = new Date(new Date(startsAt).getTime() + HOUR);
      await d.sweep(a.tenantId, new Date(end.getTime() - 1000));
      expect(await decisionsOf(id)).toEqual([]);
      await moveTo(new Date(end.getTime() + MINUTE));
      const swept = await d.sweep(a.tenantId, h.clock.now());
      expect(swept.outcome.released).toBeGreaterThanOrEqual(1);
      expect(await decisionsOf(id)).toEqual([
        { state: 'released', held: '500000', released: '500000', deducted: '0', by: 'system', reason: null },
      ]);
      // A second tick decides nothing again.
      await d.sweep(a.tenantId, h.clock.now());
      expect(await decisionsOf(id)).toHaveLength(1);
      await drainDeposits(d);
      expect((await depositLotsOf(id)).map((l) => l.original)).toEqual(['500000']);
      expect(await usableOf('D-8')).toBe(500_000n);
    } finally {
      await setFlag('bkg.deposit_release', true);
    }
    const desk = await freshToken(h, a.frontDesk);
    const on = await release(desk, id, { version: await versionOf(id), released: '0', reason: 'Too late' });
    expect([on.status, on.body.error?.code]).toEqual([409, 'INVALID_STATE']);
    const read = await h.get(`/properties/${P}/bookings/${id}`, admin);
    expect(read.body.depositRelease).toMatchObject({ state: 'released', decidedBy: 'system' });
    await expectMoneyIdentities(h, a.tenantId, 'swept');
  });

  it('ADR-0007 (ct m3): a decision replayed with its key after the flag was turned off answers the stored first result; a new key is 404 FEATURE_DISABLED', async () => {
    const { id, pm } = await endedPaidBooking('D-23');
    const body = { version: await versionOf(id), released: '400000', reason: 'Stains' };
    const key = newKey(h);
    const first = await release(pm, id, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await setFlag('bkg.deposit_release', false);
    try {
      const again = await release(pm, id, body, key);
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toEqual(first.body);
      const fresh = await release(pm, id, body);
      expect([fresh.status, fresh.body.error?.code]).toEqual([404, 'FEATURE_DISABLED']);
    } finally {
      await setFlag('bkg.deposit_release', true);
    }
    expect(await decisionsOf(id)).toHaveLength(1);
    await drainDeposits();
    await expectMoneyIdentities(h, a.tenantId, 'replay after flag off');
  });

  it('OQ-220: on, the sweep releases nothing (staff decide)', async () => {
    const tok = await consumerFor('D-9');
    const startsAt = slotAhead(3);
    const { id } = await paidBooking(tok, 'D-9', startsAt);
    await pastEnd(startsAt);
    const swept = await depositConsumers(h).sweep(a.tenantId, h.clock.now());
    expect(swept.outcome.released).toBe(0);
    expect(await decisionsOf(id)).toEqual([]);
  });
});

describe('BR-BKG-09 / OQ-221 a paid no-show keeps its fee; its deposit follows the same rule', () => {
  it('BR-BKG-09 / BKG-11: after the grace staff mark it no-show (refund 0), then release part of the deposit with a reason', async () => {
    const tok = await consumerFor('D-10');
    const startsAt = slotAhead(3);
    const { id } = await paidBooking(tok, 'D-10', startsAt);
    await moveTo(new Date(new Date(startsAt).getTime() + HOUR + 31 * MINUTE));
    const desk = await freshToken(h, a.frontDesk);
    const ns = await h.req('post', `/properties/${P}/bookings/${id}/no-show`, {
      token: desk,
      body: { version: await versionOf(id) },
    });
    expect(ns.status, JSON.stringify(ns.body)).toBe(200);
    expect(ns.body).toMatchObject({ status: 'no_show', refund: '0' });
    const read = await h.get(`/properties/${P}/bookings/${id}`, desk);
    expect(read.body.depositRelease).toMatchObject({ state: 'held', released: null });
    const res = await release(await freshToken(h, a.pm), id, {
      version: await versionOf(id),
      released: '300000',
      reason: 'No-show cleaning',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'no_show', refund: '0' });
    await drainDeposits();
    expect((await depositLotsOf(id)).map((l) => l.original)).toEqual(['300000']);
    expect(await invoiceOf(id)).toMatchObject({ status: 'paid', paid: '677000' });
    expect(await usableOf('D-10')).toBe(300_000n);
    await expectMoneyIdentities(h, a.tenantId, 'no-show release');
  });
});

describe('OQ-297 (arch recommendation, ct m2) every write answer carries the deposit and the payment ids exactly as the next GET', () => {
  /** The staff answer of a write against the staff GET right after it (same token): the whole body, so depositRelease and paymentRefs too. */
  const sameAsGet = async (token: string, id: string, answer: { status: number; body: Record<string, unknown> }) => {
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const read = await h.get(`/properties/${P}/bookings/${id}`, token);
    expect(read.status).toBe(200);
    expect(answer.body.depositRelease).toEqual(read.body.depositRelease);
    expect(answer.body.paymentRefs).toEqual(read.body.paymentRefs);
    expect(answer.body).toEqual(read.body);
    return read.body;
  };
  const write = (token: string, id: string, action: string, body: Record<string, unknown>, idempotent = false) =>
    h.req('post', `/properties/${P}/bookings/${id}/${action}`, {
      token,
      body,
      ...(idempotent ? { headers: { 'Idempotency-Key': newKey(h) } } : {}),
    });

  it('OQ-297: check-in and complete of a paid booking answer its held deposit and its Receivables ids as GET does', async () => {
    const tok = await consumerFor('D-25');
    const startsAt = slotAhead(3);
    const { id } = await paidBooking(tok, 'D-25', startsAt);
    await moveTo(new Date(new Date(startsAt).getTime() + MINUTE));
    const desk = await freshToken(h, a.frontDesk);
    const checkedIn = await sameAsGet(desk, id, await write(desk, id, 'check-in', { version: await versionOf(id) }));
    expect(checkedIn).toMatchObject({ status: 'checked_in', depositRelease: { state: 'held' } });
    expect(checkedIn.paymentRefs).toMatchObject({ invoiceId: expect.any(String) });
    await pastEnd(startsAt);
    const desk2 = await freshToken(h, a.frontDesk);
    const completed = await sameAsGet(desk2, id, await write(desk2, id, 'complete', { version: await versionOf(id) }));
    expect(completed).toMatchObject({ status: 'completed', depositRelease: { state: 'held' } });
  });

  it('OQ-297: a no-show answers as GET does', async () => {
    const tok = await consumerFor('D-26');
    const startsAt = slotAhead(3);
    const { id } = await paidBooking(tok, 'D-26', startsAt);
    await moveTo(new Date(new Date(startsAt).getTime() + HOUR + 31 * MINUTE));
    const desk = await freshToken(h, a.frontDesk);
    const noShow = await sameAsGet(desk, id, await write(desk, id, 'no-show', { version: await versionOf(id) }));
    expect(noShow).toMatchObject({ status: 'no_show', depositRelease: { state: 'held' } });
  });

  it('OQ-297: a staff cancellation answers as GET does (and so does its replay)', async () => {
    const tok = await consumerFor('D-27');
    const { id } = await paidBooking(tok, 'D-27', slotAhead(48));
    const desk = await freshToken(h, a.frontDesk);
    const key = newKey(h);
    const cancel = () =>
      h.req('post', `/properties/${P}/bookings/${id}/cancel`, {
        token: desk,
        body: { version: 2, reason: 'Synthetic staff cancellation' },
        headers: { 'Idempotency-Key': key },
      });
    expect(await versionOf(id)).toBe(2);
    const cancelled = await sameAsGet(desk, id, await cancel());
    expect(cancelled).toMatchObject({ status: 'cancelled' });
    expect(cancelled.paymentRefs).toMatchObject({ invoiceId: expect.any(String) });
    await sameAsGet(desk, id, await cancel());
  });

  it('OQ-297: approving and rejecting a paid booking pending approval answer as GET does', async () => {
    const desk = await freshToken(h, a.frontDesk);
    const toApprove = await paidBooking(await consumerFor('D-28'), 'D-28', slotAhead(48), approvalHall);
    const approved = await sameAsGet(
      desk,
      toApprove.id,
      await write(desk, toApprove.id, 'approve', { version: await versionOf(toApprove.id) }),
    );
    expect(approved).toMatchObject({ status: 'confirmed', depositRelease: { state: 'held' } });
    const toReject = await paidBooking(await consumerFor('D-29'), 'D-29', slotAhead(48), approvalHall);
    const rejected = await sameAsGet(
      desk,
      toReject.id,
      await write(desk, toReject.id, 'reject', { version: await versionOf(toReject.id), reason: 'Synthetic clash' }),
    );
    expect(rejected).toMatchObject({ status: 'rejected' });
  });

  it('OQ-297: a checked-in booking completed after its deposit was decided answers the decision as GET does', async () => {
    const tok = await consumerFor('D-33');
    const startsAt = slotAhead(3);
    const { id } = await paidBooking(tok, 'D-33', startsAt);
    await moveTo(new Date(new Date(startsAt).getTime() + MINUTE));
    const desk = await freshToken(h, a.frontDesk);
    await sameAsGet(desk, id, await write(desk, id, 'check-in', { version: await versionOf(id) }));
    await pastEnd(startsAt);
    const pm = await freshToken(h, a.pm);
    const decided = await release(pm, id, {
      version: await versionOf(id),
      released: '450000',
      reason: 'Synthetic wear',
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    const completed = await sameAsGet(pm, id, await write(pm, id, 'complete', { version: await versionOf(id) }));
    expect(completed).toMatchObject({
      status: 'completed',
      depositRelease: { state: 'partially_released', released: '450000', reason: 'Synthetic wear' },
    });
  });

  it('OQ-297: the deposit release answer carries the payment ids as GET does (and its decision)', async () => {
    const { id, pm } = await endedPaidBooking('D-30');
    const res = await release(pm, id, { version: await versionOf(id), released: '400000', reason: 'Synthetic damage' });
    const read = await sameAsGet(pm, id, res);
    expect(read).toMatchObject({ depositRelease: { state: 'partially_released', released: '400000' } });
    expect(read.paymentRefs).toMatchObject({ invoiceId: expect.any(String) });
  });
});

describe('OQ-210 / R13 the credit never exceeds what was received', () => {
  it('BKG-12 / OQ-210: an add-to-invoice booking whose invoice is unpaid: the release is applied to its open balance first, no free credit', async () => {
    await consumerFor('D-11');
    const startsAt = slotAhead(3);
    const pm = await freshToken(h, a.pm);
    const body = { amenityId: hall, startsAt: [startsAt], headCount: 1, unitId: units['D-11'] };
    const q = await h.req('post', `/properties/${P}/bookings/quote`, { token: pm, body });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const res = await h.req('post', `/properties/${P}/bookings`, {
      token: pm,
      body: {
        ...body,
        memberId: await memberOf('D-11'),
        acceptedTermsHash: q.body.termsHash,
        paymentOption: 'add_to_invoice',
      },
      headers: { 'Idempotency-Key': newKey(h) },
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.id as string;
    await sagaConsumers(h).drain();
    expect(await invoiceOf(id)).toMatchObject({ status: 'posted', paid: '0', total: '677000' });
    await pastEnd(startsAt);
    const r = await release(await freshToken(h, a.frontDesk), id, { version: await versionOf(id), released: '500000' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await drainDeposits();
    expect((await depositLotsOf(id)).map((l) => l.original)).toEqual(['500000']);
    expect(await creditedOf(id)).toEqual([
      expect.objectContaining({ requestedMinor: '500000', creditedMinor: '500000', appliedMinor: '500000' }),
    ]);
    expect(await invoiceOf(id)).toMatchObject({ status: 'partially_paid', paid: '500000' });
    expect(await usableOf('D-11')).toBe(0n);
    await expectMoneyIdentities(h, a.tenantId, 'add to invoice release');
  });

  it('R13 / OQ-217: a payment reversed after the release takes back the unspent deposit credit first: the reopened invoice is settled from it, no free credit remains', async () => {
    const { id, paymentId, desk } = await endedPaidBooking('D-12');
    expect((await release(desk, id, { version: await versionOf(id), released: '500000' })).status).toBe(200);
    await drainDeposits();
    expect(await usableOf('D-12')).toBe(500_000n);
    await reverse(paymentId);
    await drainDeposits();
    expect(await invoiceOf(id)).toMatchObject({ status: 'partially_paid', paid: '500000' });
    expect(await usableOf('D-12')).toBe(0n);
    expect(await depositLotsOf(id)).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'reversed after release');
  });

  it('R13 / NFR-13 (arch m5): a deposit credit partly spent before the payment is reversed: the rest stays a debt audited and alerted under its own names (deposit_release_debt), never as a refund debt', async () => {
    const { id, paymentId, desk } = await endedPaidBooking('D-21');
    expect((await release(desk, id, { version: await versionOf(id), released: '500000' })).status).toBe(200);
    await drainDeposits();
    const spent = await postInvoice(h, admin, P, unitBody(units['D-21']!, [LINE]));
    expect(spent.status, JSON.stringify(spent.body)).toBe(201);
    expect(await usableOf('D-21')).toBe(382_000n);
    await reverse(paymentId);
    const invoice = (await invoiceOf(id))!;
    expect(invoice).toMatchObject({ status: 'partially_paid', paid: '382000' });
    expect(await usableOf('D-21')).toBe(0n);
    const [lot] = await depositLotsOf(id);
    const audit = await sql<{ action: string; after: Record<string, unknown> }>(
      h,
      `SELECT action, after FROM audit.audit_log
        WHERE action IN ('receivables.booking.refund_debt', 'receivables.booking.deposit_release_debt') AND entity_id = $1`,
      [invoice.id],
    );
    expect(audit).toEqual([
      {
        action: 'receivables.booking.deposit_release_debt',
        after: expect.objectContaining({
          invoiceId: invoice.id,
          lotId: lot!.id,
          appliedMinor: '382000',
          debtMinor: '295000',
        }),
      },
    ]);
    const ofInvoice = (name: string) => alertsNamed(name).filter((x) => x.invoiceId === invoice.id);
    expect(ofInvoice('receivables_deposit_release_debt')).toEqual([
      expect.objectContaining({ invoiceId: invoice.id, lotId: lot!.id }),
    ]);
    expect(ofInvoice('receivables_booking_refund_debt')).toEqual([]);
    await expectMoneyIdentities(h, a.tenantId, 'deposit debt');
  });
});

describe('OQ-298 (owner ruling R33) a credit-on-receipt cheque counts as received; a later bounce leaves the existing debt', () => {
  it('OQ-298 / R13 / PAY-05: an add-to-invoice booking paid by a cheque credited on receipt releases its whole deposit as free credit; the cheque bouncing after part was spent leaves the deposit debt audited; BR-MNY-04 holds', async () => {
    await consumerFor('D-22');
    const accountant = await freshToken(h, a.accountant);
    const readSettings = await h.get(`/properties/${P}/payment-settings`, admin);
    expect(readSettings.status, JSON.stringify(readSettings.body)).toBe(200);
    const on = await h.patch(`/properties/${P}/payment-settings`, admin, {
      version: readSettings.body.version,
      creditOnReceipt: true,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    try {
      const startsAt = slotAhead(3);
      const pm = await freshToken(h, a.pm);
      const body = { amenityId: hall, startsAt: [startsAt], headCount: 1, unitId: units['D-22'] };
      const q = await h.req('post', `/properties/${P}/bookings/quote`, { token: pm, body });
      expect(q.status, JSON.stringify(q.body)).toBe(200);
      const res = await h.req('post', `/properties/${P}/bookings`, {
        token: pm,
        body: {
          ...body,
          memberId: await memberOf('D-22'),
          acceptedTermsHash: q.body.termsHash,
          paymentOption: 'add_to_invoice',
        },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const id = res.body.id as string;
      await sagaConsumers(h).drain();
      expect(await invoiceOf(id)).toMatchObject({ status: 'posted', paid: '0', total: '677000' });
      const accountId = (
        await sql<{ id: string }>(h, `SELECT id::text AS id FROM receivables.billable_account WHERE unit_id = $1`, [
          units['D-22'],
        ])
      )[0]!.id;
      const today = () => new Date(h.clock.now().getTime() + 330 * MINUTE).toISOString().slice(0, 10);
      const cheque = await h.req('post', `/properties/${P}/payments/offline`, {
        token: accountant,
        body: {
          accountId,
          mode: 'cheque',
          amountMinor: 677_000,
          paymentDate: today(),
          bankName: 'Synthetic Test Bank',
          chequeNumber: '000822',
          chequeDate: today(),
        },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(cheque.status, JSON.stringify(cheque.body)).toBe(201);
      expect(cheque.body).toMatchObject({ state: 'received', cheque: { creditOnReceipt: true } });
      // R33: the provisional allocation is what the invoice received.
      expect(await invoiceOf(id)).toMatchObject({ status: 'paid', paid: '677000' });
      await pastEnd(startsAt);
      const r = await release(await freshToken(h, a.pm), id, { version: await versionOf(id), released: '500000' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      await drainDeposits();
      expect(await creditedOf(id)).toEqual([
        expect.objectContaining({ requestedMinor: '500000', creditedMinor: '500000', appliedMinor: '0' }),
      ]);
      expect(await usableOf('D-22')).toBe(500_000n);
      const spent = await postInvoice(h, admin, P, unitBody(units['D-22']!, [LINE]));
      expect(spent.status, JSON.stringify(spent.body)).toBe(201);
      expect(await usableOf('D-22')).toBe(382_000n);
      const acc = await freshToken(h, a.accountant);
      const dep = await h.req('post', `/properties/${P}/payments/${cheque.body.id}/cheque-status`, {
        token: acc,
        body: { version: cheque.body.version, status: 'deposited', date: today() },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(dep.status, JSON.stringify(dep.body)).toBe(200);
      const bounce = await h.req('post', `/properties/${P}/payments/${cheque.body.id}/cheque-status`, {
        token: acc,
        body: { version: dep.body.version, status: 'bounced', date: today(), reason: 'Funds insufficient' },
        headers: { 'Idempotency-Key': newKey(h) },
      });
      expect(bounce.status, JSON.stringify(bounce.body)).toBe(200);
      const invoice = (await invoiceOf(id))!;
      expect(invoice).toMatchObject({ status: 'partially_paid', paid: '382000' });
      expect(await usableOf('D-22')).toBe(0n);
      const [lot] = await depositLotsOf(id);
      const audit = await sql<{ action: string; after: Record<string, unknown> }>(
        h,
        `SELECT action, after FROM audit.audit_log
          WHERE action IN ('receivables.booking.refund_debt', 'receivables.booking.deposit_release_debt') AND entity_id = $1`,
        [invoice.id],
      );
      expect(audit).toEqual([
        {
          action: 'receivables.booking.deposit_release_debt',
          after: expect.objectContaining({ lotId: lot!.id, appliedMinor: '382000', debtMinor: '295000' }),
        },
      ]);
      await expectMoneyIdentities(h, a.tenantId, 'OQ-298 cheque bounce');
    } finally {
      const now = await h.get(`/properties/${P}/payment-settings`, admin);
      const off = await h.patch(`/properties/${P}/payment-settings`, admin, {
        version: now.body.version,
        creditOnReceipt: false,
      });
      expect(off.status, JSON.stringify(off.body)).toBe(200);
    }
  });
});

/** PAY-07: the accountant asks, the admin approves; the saga then sees the reversal. */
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
  await sagaConsumers(h).drain();
}

describe('@isolation BR-ACC-01 / NFR-08 the deposit release', () => {
  it('@isolation BR-ACC-01: another property (path or staff) and another tenant are 404 with exactly one denial row each; nothing is written', async () => {
    const { id } = await endedPaidBooking('D-13');
    const version = await versionOf(id);
    const body = { version, released: '500000' };
    const before = Number((await denialRows(h, id))[0]!.n);
    const viaP2 = await release(admin, id, body, newKey(h), a.p2);
    expect(viaP2.status).toBe(404);
    expect(Number((await denialRows(h, id))[0]!.n)).toBe(before + 1);
    const pm2 = await release(await freshToken(h, a.pm2), id, body, newKey(h), a.p2);
    expect(pm2.status).toBe(404);
    expect(Number((await denialRows(h, id))[0]!.n)).toBe(before + 2);
    const other = await release(await freshToken(h, b.admin), id, body, newKey(h), b.p1);
    expect(other.status).toBe(404);
    expect(Number((await denialRows(h, id))[0]!.n)).toBe(before + 3);
    expect((await release(admin, 'not-a-uuid', body)).status).toBe(404);
    expect(await decisionsOf(id)).toEqual([]);
    const me = await h.get(`/me/bookings/${id}?propertyId=${P}`, await freshToken(h, b.consumer));
    expect(me.status).toBe(404);
  });

  it('@isolation NFR-08: the flag-off sweep of tenant B leaves tenant A untouched; a release event in tenant B naming a booking of A credits nothing', async () => {
    const tok = await consumerFor('D-14');
    const startsAt = slotAhead(3);
    const { id } = await paidBooking(tok, 'D-14', startsAt);
    await pastEnd(startsAt);
    const d = depositConsumers(h);
    const swept = await d.sweep(b.tenantId, h.clock.now(), async () => false);
    expect(swept.outcome.released).toBe(0);
    expect(await decisionsOf(id)).toEqual([]);
    const outcome = await d.releases.handle({
      eventId: h.ids.next(),
      tenantId: b.tenantId,
      propertyId: b.p1,
      payload: {
        bookingId: id,
        depositId: h.ids.next(),
        amenityId: hall,
        memberId: await memberOf('D-14'),
        accountId: h.ids.next(),
        state: 'released',
        heldMinor: '500000',
        releasedMinor: '500000',
        deductedMinor: '0',
        decidedBy: 'staff',
        version: 1,
      },
    });
    expect(['unplaced', 'ignored']).toContain(outcome);
    expect(await depositLotsOf(id)).toEqual([]);
    await expectMoneyIdentities(h, a.tenantId, 'isolation A');
    await expectMoneyIdentities(h, b.tenantId, 'isolation B');
  });
});

describe('@concurrency BKG-12 races decide once', () => {
  it('@concurrency OQ-220: two releases racing (different keys): exactly one 200, the other 409 INVALID_STATE; one row, one event, one lot', async () => {
    const { id, desk } = await endedPaidBooking('D-15');
    const version = await versionOf(id);
    const pm = await freshToken(h, a.pm);
    const [x, y] = await Promise.all([
      release(desk, id, { version, released: '500000' }),
      release(pm, id, { version, released: '200000', reason: 'Scratches' }),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    expect([x, y].find((r) => r.status === 409)!.body.error?.code).toBe('INVALID_STATE');
    expect(await decisionsOf(id)).toHaveLength(1);
    expect(await releasedEventsOf(id)).toHaveLength(1);
    await drainDeposits();
    expect(await depositLotsOf(id)).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'two releases');
  });

  it('@concurrency OQ-220: a staff release racing the system sweep (the flag flipped off meanwhile): exactly one decision and one event', async () => {
    const { id, pm } = await endedPaidBooking('D-16');
    const version = await versionOf(id);
    const d = depositConsumers(h);
    const [r] = await Promise.all([
      release(pm, id, { version, released: '450000', reason: 'Dents' }),
      d.sweep(a.tenantId, h.clock.now(), async () => false),
    ]);
    expect([200, 409]).toContain(r.status);
    const rows = await decisionsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.by).toBe(r.status === 200 ? 'staff' : 'system');
    expect(await releasedEventsOf(id)).toHaveLength(1);
    await drainDeposits(d);
    expect(await depositLotsOf(id)).toHaveLength(1);
    await expectMoneyIdentities(h, a.tenantId, 'release vs sweep');
  });

  it('@concurrency R13: a release racing a payment reversal: whichever lands first, the reopened invoice is settled from the deposit credit and no free credit remains', async () => {
    const { id, paymentId, desk } = await endedPaidBooking('D-17');
    const version = await versionOf(id);
    await Promise.all([
      release(desk, id, { version, released: '500000' }).then((r) =>
        expect(r.status, JSON.stringify(r.body)).toBe(200),
      ),
      reverse(paymentId),
    ]);
    await drainDeposits();
    await sagaConsumers(h).drain();
    expect(await depositLotsOf(id)).toHaveLength(1);
    expect(await invoiceOf(id)).toMatchObject({ status: 'partially_paid', paid: '500000' });
    expect(await usableOf('D-17')).toBe(0n);
    await expectMoneyIdentities(h, a.tenantId, 'release vs reversal');
  });

  it.each([
    ['the credit started first', 'D-31', true],
    ['the reversal started first', 'D-32', false],
  ] as const)(
    '@concurrency R13 / BR-MNY-04 (ct m5): the consumer crediting the released deposit races a payment reversal re-applying the lot under the account lock (%s): one lot, the reopened invoice settled from it, no free credit, the identities hold',
    async (_label, unit, creditFirst) => {
      const { id, paymentId, pm } = await endedPaidBooking(unit);
      const res = await release(pm, id, { version: await versionOf(id), released: '500000' });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      await sagaConsumers(h).drain();
      const d = depositConsumers(h);
      const credit = () => d.deliverReleases();
      const reversal = () => reverse(paymentId);
      await Promise.all(creditFirst ? [credit(), reversal()] : [reversal(), credit()]);
      await drainDeposits(d);
      await sagaConsumers(h).drain();
      expect(await depositLotsOf(id)).toHaveLength(1);
      expect(await invoiceOf(id)).toMatchObject({ status: 'partially_paid', paid: '500000' });
      expect(await usableOf(unit)).toBe(0n);
      expect(await creditedOf(id)).toHaveLength(1);
      await expectMoneyIdentities(h, a.tenantId, `credit vs reversal (${unit})`);
    },
  );
});

describe('R41 / OQ-314 (I6 slice 10 fix) a staff cancel replay answers the stored deposit release mode', () => {
  it('R41 / ADR-0007: a staff cancel of a deposit booking replayed after bkg.deposit_release was turned off answers its first body (mode manual), while the staff GET says automatic', async () => {
    const { id } = await paidBooking(await consumerFor('D-34'), 'D-34', slotAhead(48));
    const desk = await freshToken(h, a.frontDesk);
    const key = newKey(h);
    const body = { version: await versionOf(id), reason: 'Synthetic staff cancellation' };
    const cancel = () =>
      h.req('post', `/properties/${P}/bookings/${id}/cancel`, {
        token: desk,
        body,
        headers: { 'Idempotency-Key': key },
      });
    const first = await cancel();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.depositRelease).toMatchObject({ mode: 'manual' });
    await setFlag('bkg.deposit_release', false);
    try {
      const again = await cancel();
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toEqual(first.body);
      const read = await h.get(`/properties/${P}/bookings/${id}`, desk);
      expect(read.body.depositRelease).toMatchObject({ mode: 'automatic' });
    } finally {
      await setFlag('bkg.deposit_release', true);
    }
  });
});
