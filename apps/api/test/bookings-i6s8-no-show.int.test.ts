import type { FakePaymentGateway } from '@propsquare/infrastructure-receivables';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { putAmenityWrite } from './support/amenity';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { BANK, newGstin, newKey, sql } from './support/receivables-s2';
import { refundConsumers } from './support/refunds';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { expectMoneyIdentities, sagaConsumers } from './support/saga';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 8 over HTTP and PostgreSQL (BR-BKG-09, BKG-11, OQ-221, BKG-12, BR-MNY-04). The I3 no-show path on a paid booking, on
 * the injected clock: with `bkg.attendance` off the route is the P1 404 FEATURE_DISABLED and nothing changes; with it on, staff
 * mark the booking no-show after the grace period: the fee and its tax are kept (refund 0, no refund split, no refund-due event,
 * no booking_refund credit), the booking invoice stays paid, and the deposit stays held (no deposit decision is written by the
 * no-show). BR-MNY-04 holds after. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let admin: string;
let P: string;
let credentialId: string;
let hall: string;
const units: Record<string, string> = {};
const KEY_ID = 'rzp_test_SYNTHS80801';
const WEBHOOK_SECRET = 'SYNTH-WEBHOOK-SECRET-S8-0801';
const HOUR = 3_600_000;
const MINUTE = 60_000;
const ALL_DAY = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '00:00', closes: '24:00' }));

const slotAhead = (hours: number) => {
  const ist = h.clock.now().getTime() + hours * HOUR + 330 * MINUTE;
  return new Date(Math.ceil(ist / HOUR) * HOUR - 330 * MINUTE).toISOString();
};
const gw = () => h.built.paymentGateway as unknown as FakePaymentGateway;
const setAttendance = (enabled: boolean) =>
  h.put('/platform/feature-flags', w.platformToken, { key: 'bkg.attendance', enabled, tenantId: a.tenantId });
const webhook = (d: { rawBody: Uint8Array; signature: string | null; eventId: string | null }) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (d.signature !== null) headers['x-razorpay-signature'] = d.signature;
  if (d.eventId !== null) headers['x-razorpay-event-id'] = d.eventId;
  return h
    .req('post', `/webhooks/payments/razorpay/${a.tenantId}/${credentialId}`, { headers })
    .send(Buffer.from(d.rawBody).toString('utf8'));
};
const noShow = (token: string, bookingId: string, version: number) =>
  h.req('post', `/properties/${P}/bookings/${bookingId}/no-show`, { token, body: { version } });
const versionOf = async (bookingId: string) =>
  (await sql<{ version: number }>(h, `SELECT version FROM bookings.booking WHERE id = $1`, [bookingId]))[0]!.version;
const invoiceOf = async (bookingId: string) =>
  (
    await sql<{ status: string; paid: string }>(
      h,
      `SELECT status, amount_paid_minor::text AS paid FROM receivables.invoice WHERE booking_reference = $1`,
      [bookingId],
    )
  )[0];

async function paidBooking(token: string, unitCode: string, startsAt: string) {
  const body = { amenityId: hall, startsAt: [startsAt], headCount: 1, unitId: units[unitCode] };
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
  return id;
}

async function consumerFor(unitCode: string): Promise<string> {
  const mobile = '+919800008101';
  const name = 'Slice Eight Resident';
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
  await node(h, P, admin, { name: 'Tower N' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv = ['code,unitType,structurePath,area,areaUom,bedrooms,status', 'N-1,Flat,Tower N,,,,vacant'].join('\r\n');
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, `${csv}\r\n`)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  const entityId = (
    await expectStatus(
      await h.req('post', `/properties/${P}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Slice Eight No-show Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  const cred = await h.req('put', `/properties/${P}/collecting-entities/${entityId}/gateway-credential`, {
    token: admin,
    body: { keyId: KEY_ID, keySecret: 'SYNTH-KEY-SECRET-S8-0801', webhookSecret: WEBHOOK_SECRET },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cred.status, JSON.stringify(cred.body)).toBe(200);
  credentialId = cred.body.credentialId as string;
  const head = await h.post(`/properties/${P}/charge-heads`, admin, {
    name: 'Amenity booking N8',
    taxRateBp: 1800,
    hsnSac: '999652',
    ledgerCode: 'GL-4400',
    allocationPriority: 980,
  });
  expect(head.status, JSON.stringify(head.body)).toBe(201);
  const amenity = await h.post(`/properties/${P}/amenities`, admin, {
    name: 'Hall N8',
    category: 'Hall',
    mode: 'exclusive',
  });
  expect(amenity.status, JSON.stringify(amenity.body)).toBe(201);
  hall = amenity.body.id as string;
  const base = `/properties/${P}/amenities/${hall}`;
  expect((await putAmenityWrite(h, `${base}/schedule`, admin, { windows: ALL_DAY })).status).toBe(200);
  const priced = await putAmenityWrite(h, `${base}/price-rules`, admin, {
    basis: 'per_slot',
    standard: '150000',
    deposit: '500000',
    chargeHeadId: head.body.id,
  });
  expect(priced.status, JSON.stringify(priced.body)).toBe(200);
}, 900_000);

afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

describe('BR-BKG-09 / BKG-11 a paid no-show keeps its fee; its deposit stays held', () => {
  it('BKG-11 / BR-BKG-09 / OQ-221: flag off is 404 FEATURE_DISABLED; flag on, after the grace (injected clock) the paid booking is no_show with refund 0, no refund-due, the invoice still paid and no deposit decision', async () => {
    const tok = await consumerFor('N-1');
    const startsAt = slotAhead(3);
    const id = await paidBooking(tok, 'N-1', startsAt);
    const invoice = await invoiceOf(id);
    expect(invoice).toMatchObject({ status: 'paid', paid: '677000' });

    expect((await setAttendance(false)).status).toBe(200);
    const off = await noShow(await freshToken(h, a.frontDesk), id, await versionOf(id));
    expect([off.status, off.body.error?.code]).toEqual([404, 'FEATURE_DISABLED']);
    expect(off.body.error?.details).toEqual([{ flag: 'bkg.attendance' }]);
    expect((await setAttendance(true)).status).toBe(200);

    // The injected clock past the end plus the 30 minute grace; staff sign in again on the moved clock (OQ-241, OQ-242).
    h.clock.setAt(new Date(new Date(startsAt).getTime() + HOUR + 31 * MINUTE));
    const desk = await freshToken(h, a.frontDesk);
    const res = await noShow(desk, id, await versionOf(id));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: 'no_show',
      refund: '0',
      refundSplit: null,
      fee: '150000',
      deposit: '500000',
    });

    await refundConsumers(h).deliverRefunds();
    const types = await sql<{ type: string }>(
      h,
      `SELECT type FROM bookings.outbox_event WHERE aggregate_id = $1 ORDER BY occurred_at, id`,
      [id],
    );
    expect(types.map((t) => t.type)).toContain('bookings.booking.no-show.v1');
    expect(types.map((t) => t.type)).not.toContain('bookings.booking.refund-due.v1');
    expect(await invoiceOf(id)).toMatchObject({ status: 'paid', paid: '677000' });
    const lots = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.advance_credit c JOIN receivables.invoice i ON i.id = c.ref_id
        WHERE i.booking_reference = $1`,
      [id],
    );
    expect(lots[0]!.n).toBe('0');
    const deposits = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM bookings.booking_deposit WHERE booking_id = $1`,
      [id],
    );
    expect(deposits[0]!.n).toBe('0');
    await expectMoneyIdentities(h, a.tenantId, 'paid no-show');
  }, 300_000);
});
