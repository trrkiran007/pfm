import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainMemberInvitations } from './support/consumers';
import { startHarness, type Harness } from './support/harness';
import { putAmenityWrite } from './support/amenity';
import { todayIst } from './support/receivables-invariants';
import { expectDocumented, expectShape } from './support/receivables-qa-s3';
import { BANK, LINE, makeProperty, newGstin, newKey, postInvoice, sql, unitBody } from './support/receivables-s2';
import { accountOf, denialRows } from './support/receivables-s3';
import { allItems, csvPost, expectStatus, node, setLevels, unitType } from './support/registry';
import { acceptInviteRaw, buildWorld, freshToken, switchTo, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 2 over HTTP and PostgreSQL (BKG-02, AMN-04, OQ-208, OQ-213, OQ-228, OQ-230, OQ-232, BR-MNY-02, BR-ACC-01,
 * API-08, NFR-08). `POST .../bookings/quote` answers a paid amenity's tax per line (half-up), round-off, untaxed deposit
 * and total as Receivables prices them, equal to an invoice posted with the same lines, round-off on and off; every
 * refusal reason is 422 BOOKING_CHARGE_NOT_POSTABLE with its stable code, on the quote and on creation, with no hold row,
 * outbox event or audit row; the terms hash covers the charge (a stale hash is 409 TERMS_CHANGED, a current one still
 * 422 PAID_BOOKING_NOT_AVAILABLE until slice 3); the consumer's quote shows the usable credit of their unit account only
 * (another unit is 400 on unitId, another property or tenant the audited 404, no credit in any refusal); staff quotes have
 * no credit; `fields` and `include`; the amenity detail flags an unusable head. Synthetic data only.
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let admin: string;
let P: string;
let entityId: string;
let head18: string;
let hall: string;
let oddHall: string;
let pool: string;
let resident: string;
let neighbour: string;
const units: Record<string, string> = {};

const ALL_DAYS = Array.from({ length: 7 }, (_, i) => ({ weekday: i + 1, opens: '06:00', closes: '22:00' }));
let nextDay = 0;
/**
 * A property-local day 2 to 21 days ahead of the harness clock, inside the default 30-day advance window (quotes hold
 * nothing and paid holds are refused in this slice, so days may repeat).
 */
const freshDay = () => {
  const d = new Date(`${todayIst(h)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 2 + (nextDay++ % 20));
  return d.toISOString().slice(0, 10);
};
/** HH:MM in Asia/Kolkata on `day`, as an ISO instant. */
const at = (day: string, hhmm: string) => {
  const [hh, mm] = hhmm.split(':').map(Number) as [number, number];
  return new Date(new Date(`${day}T00:00:00Z`).getTime() + (hh * 60 + mm - 330) * 60_000).toISOString();
};
const quote = (token: string | null, propertyId: string, body: object, query: Record<string, string> = {}) =>
  h.req('post', `/properties/${propertyId}/bookings/quote`, { token, body, query });
const book = (token: string, propertyId: string, body: object) =>
  h.req('post', `/properties/${propertyId}/bookings`, { token, body, headers: { 'Idempotency-Key': newKey(h) } });
const bodyFor = (amenityId: string, day = freshDay(), extra: object = {}) => ({
  amenityId,
  startsAt: [at(day, '10:00')],
  headCount: 1,
  ...extra,
});
const reasonOf = (res: { body: { error?: { details?: { field?: string; code?: string }[] } } }) =>
  res.body.error?.details?.find((d) => d.field === 'reason')?.code;

/** F11 (I6 slice 2 fix, contract-tester m2): allocation priorities from a module counter, never Math.random(). */
let nextPriority = 600;
async function newHead(propertyId: string, token: string, over: Record<string, unknown> = {}): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/charge-heads`, token, {
    name: `Amenity booking ${h.ids.next().slice(-8)}`,
    taxRateBp: 1800,
    hsnSac: '999652',
    ledgerCode: 'GL-4400',
    allocationPriority: nextPriority++,
    ...over,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function newAmenity(
  propertyId: string,
  token: string,
  price: Record<string, unknown>,
  name = `Hall ${h.ids.next().slice(-6)}`,
): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/amenities`, token, { name, category: 'Hall', mode: 'exclusive' });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const id = res.body.id as string;
  const base = `/properties/${propertyId}/amenities/${id}`;
  expect((await putAmenityWrite(h, `${base}/schedule`, token, { windows: ALL_DAYS })).status).toBe(200);
  const priced = await putAmenityWrite(h, `${base}/price-rules`, token, price);
  expect(priced.status, JSON.stringify(priced.body)).toBe(200);
  return id;
}

async function setRoundOff(propertyId: string, on: boolean) {
  const settings = await h.get(`/properties/${propertyId}/billing-settings`, admin);
  const patched = await h.patch(`/properties/${propertyId}/billing-settings`, admin, {
    version: settings.body.version,
    roundOffEnabled: on,
  });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
}

/** A resident with an owner occupancy of `unitCode` in the property, signed in to it (a consumer token). */
async function consumerFor(propertyId: string, mobile: string, unitCode: string, name: string): Promise<string> {
  const header = 'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary';
  const csv = [header, `${name},${mobile},,en,,${unitCode},owner,2026-01-01,,yes`].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${propertyId}/members/import?invite=true`, admin, csv)).status).toBe(200);
  await drainMemberInvitations(h);
  const accepted = await acceptInviteRaw(h, mobile, { displayName: name });
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return switchTo(h, accepted.body.accessToken as string, { tenantId: a.tenantId, propertyId });
}

/** Rows a refused request must not leave: holds of the amenity, bookings outbox events and booking audit rows of the tenant. */
async function writes(amenityId: string, tenantId: string) {
  const [holds] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM bookings.booking WHERE amenity_id = $1`,
    [amenityId],
  );
  const [events] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM bookings.outbox_event WHERE tenant_id = $1`,
    [tenantId],
  );
  const [audits] = await sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM audit.audit_log WHERE tenant_id = $1 AND action LIKE 'bookings.booking.%'`,
    [tenantId],
  );
  return { holds: holds!.n, events: events!.n, audits: audits!.n };
}

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  admin = await freshToken(h, a.admin);
  P = a.p1;
  await setLevels(h, P, admin);
  await node(h, P, admin, { name: 'Tower Q' });
  await unitType(h, P, admin, 'Flat', 'flat');
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...['Q-1', 'Q-2', 'Q-3'].map((c) => `${c},Flat,Tower Q,,,,vacant`),
    ].join('\r\n') + '\r\n';
  expect((await csvPost(h, `/properties/${P}/units/import`, admin, csv)).status).toBe(200);
  for (const u of await allItems(h, `/properties/${P}/units`, admin)) units[u.code as string] = u.id as string;
  entityId = (
    await expectStatus(
      await h.req('post', `/properties/${P}/collecting-entities`, {
        token: admin,
        body: { legalName: 'Slice Two Quote Trust', taxRegistration: newGstin(), bank: BANK },
        headers: { 'Idempotency-Key': newKey(h) },
      }),
      201,
    )
  ).id as string;
  head18 = await newHead(P, admin);
  // Party Hall as the I6 plan seeds it: per slot 1,500.00, deposit 5,000.00, the 18 per cent head.
  hall = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', deposit: '500000', chargeHeadId: head18 });
  // A fee whose tax leaves paise for the round-off: 1,000.50 + 18% = 180.09, total 1,180.59.
  oddHall = await newAmenity(P, admin, { basis: 'per_slot', standard: '100050', chargeHeadId: head18 });
  pool = await newAmenity(P, admin, { basis: 'free', standard: '0' });
  resident = await consumerFor(P, '+919800000971', 'Q-1', 'Slice Two Resident');
  neighbour = await consumerFor(P, '+919800000972', 'Q-2', 'Slice Two Neighbour');
  // Q-1's account: an invoice (1,000.00 + 18%) and a cash payment of 5,000.00 leave 3,820.00 of advance credit.
  expect((await postInvoice(h, admin, P, unitBody(units['Q-1']!, [LINE]))).status).toBe(201);
  const cash = await h.req('post', `/properties/${P}/payments/offline`, {
    token: admin,
    body: {
      accountId: (await accountOf(h, P, units['Q-1']!))!.id,
      mode: 'cash',
      amountMinor: 500_000,
      paymentDate: todayIst(h),
    },
    headers: { 'Idempotency-Key': newKey(h) },
  });
  expect(cash.status, JSON.stringify(cash.body)).toBe(201);
}, 900_000);

afterAll(async () => {
  await h?.close();
});

describe('BKG-02 acceptance: the quote shows the tax, round-off and total Receivables priced', () => {
  it('BKG-02 / AMN-04: the Party Hall quote taxes the fee at the head rate, leaves the deposit untaxed, and states the charge facts (staff, no credit)', async () => {
    const res = await quote(admin, P, bodyFor(hall));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectDocumented('quoteBooking', res, 'paid quote');
    expectShape('BookingQuote', res.body, 'paid quote');
    expect(res.body).toMatchObject({
      fee: '150000',
      tax: '27000',
      deposit: '500000',
      total: '677000',
      roundOff: '0',
      requiresPayment: true,
      termsVersion: 2,
      charge: {
        chargeHeadId: head18,
        taxRateBp: 1800,
        hsnSac: '999652',
        collectingEntityId: entityId,
        roundOffEnabled: false,
      },
    });
    expect(res.body.lines).toEqual([
      { code: 'fee', amount: '150000', description: 'Booking fee' },
      { code: 'tax', amount: '27000', description: 'Tax' },
      { code: 'deposit', amount: '500000', description: 'Refundable deposit' },
    ]);
    expect(res.body.charge.lineDescription).toMatch(/^Amenity booking /);
    expect('credit' in res.body).toBe(false);
  });

  it.each([false, true])(
    'BKG-02 / BR-MNY-02: with round-off %s the quote tax, round-off and total equal an invoice posted with the same lines',
    async (roundOff) => {
      await setRoundOff(P, roundOff);
      try {
        for (const amenity of [hall, oddHall]) {
          const res = await quote(admin, P, bodyFor(amenity));
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          const lines: unknown[] = [
            { chargeHeadId: head18, description: 'Booking fee', amountMinor: Number(res.body.fee) },
          ];
          if (res.body.deposit !== '0')
            lines.push({
              description: 'Refundable deposit',
              hsnSac: '999652',
              taxRateBp: 0,
              amountMinor: Number(res.body.deposit),
            });
          const inv = await postInvoice(h, admin, P, { target: { unitId: units['Q-3'] }, lines }, newKey(h));
          expect(inv.status, JSON.stringify(inv.body)).toBe(201);
          expect(res.body.tax).toBe(String(inv.body.taxMinor));
          expect(res.body.total).toBe(String(inv.body.totalMinor));
          expect(res.body.roundOff).toBe(String(inv.body.roundOffMinor));
          expect(res.body.charge.roundOffEnabled).toBe(roundOff);
        }
        const odd = await quote(admin, P, bodyFor(oddHall));
        expect(odd.body).toMatchObject(
          roundOff
            ? { fee: '100050', tax: '18009', roundOff: '41', total: '118100' }
            : { fee: '100050', tax: '18009', roundOff: '0', total: '118059' },
        );
      } finally {
        await setRoundOff(P, false);
      }
    },
  );

  it('BKG-02: a free amenity quotes as in I3 (no charge, terms version 1)', async () => {
    const res = await quote(admin, P, bodyFor(pool));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ fee: '0', tax: '0', total: '0', roundOff: '0', charge: null, termsVersion: 1 });
  });

  it('BKG-02: the same selection gives the same hash; a change of the head rate gives a new one', async () => {
    const day = freshDay();
    const first = await quote(admin, P, bodyFor(hall, day));
    const again = await quote(admin, P, bodyFor(hall, day));
    expect(again.body.termsHash).toBe(first.body.termsHash);
    const rated = await newHead(P, admin, { taxRateBp: 500 });
    const amenity = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: rated });
    const before = await quote(admin, P, bodyFor(amenity, day));
    const current = await h.get(`/properties/${P}/charge-heads/${rated}`, admin);
    const patched = await h.patch(`/properties/${P}/charge-heads/${rated}`, admin, {
      version: current.body.version,
      taxRateBp: 1200,
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const after = await quote(admin, P, bodyFor(amenity, day));
    expect(after.body.tax).toBe('18000');
    expect(after.body.termsHash).not.toBe(before.body.termsHash);
  });
});

describe('BKG-02 terms hash v2 at creation; no paid hold until slice 3', () => {
  it('BKG-02 / OQ-40: the current v2 hash is still 422 PAID_BOOKING_NOT_AVAILABLE; a stale hash (rate changed) is 409 TERMS_CHANGED; no hold row', async () => {
    const day = freshDay();
    const rated = await newHead(P, admin);
    const amenity = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: rated });
    const q = await quote(resident, P, bodyFor(amenity, day, { unitId: units['Q-1'] }));
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const held = await book(resident, P, {
      ...bodyFor(amenity, day),
      unitId: units['Q-1'],
      acceptedTermsHash: q.body.termsHash,
    });
    expect(held.status, JSON.stringify(held.body)).toBe(422);
    expect(held.body.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
    expectDocumented('createBooking', held, 'paid hold');
    const current = await h.get(`/properties/${P}/charge-heads/${rated}`, admin);
    expect(
      (
        await h.patch(`/properties/${P}/charge-heads/${rated}`, admin, {
          version: current.body.version,
          taxRateBp: 500,
        })
      ).status,
    ).toBe(200);
    const stale = await book(resident, P, {
      ...bodyFor(amenity, day),
      unitId: units['Q-1'],
      acceptedTermsHash: q.body.termsHash,
    });
    expect(stale.status, JSON.stringify(stale.body)).toBe(409);
    expect(stale.body.error.code).toBe('TERMS_CHANGED');
    expect((await writes(amenity, a.tenantId)).holds).toBe('0');
  });
});

describe('OQ-232 every refusal is 422 BOOKING_CHARGE_NOT_POSTABLE with its reason, before anything is written', () => {
  /** The quote and the creation of a consumer with an occupied unit (creation checks the booker before pricing). */
  async function expectRefused(propertyId: string, amenityId: string, token: string, reason: string, unitId: string) {
    const tenantId = a.tenantId;
    const before = await writes(amenityId, tenantId);
    const q = await quote(token, propertyId, bodyFor(amenityId, freshDay(), { unitId }));
    expect(q.status, JSON.stringify(q.body)).toBe(422);
    expect(q.body.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
    expect(reasonOf(q)).toBe(reason);
    expectDocumented('quoteBooking', q, reason);
    expect(Object.keys(q.body)).toEqual(['error']);
    const made = await book(token, propertyId, {
      ...bodyFor(amenityId),
      unitId,
      acceptedTermsHash: 'a'.repeat(64),
    });
    expect(made.status, JSON.stringify(made.body)).toBe(422);
    expect(made.body.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
    expect(reasonOf(made)).toBe(reason);
    expectDocumented('createBooking', made, reason);
    expect(await writes(amenityId, tenantId)).toEqual(before);
  }

  it('OQ-228: a head deleted after the rule named it: charge_head_unusable, and the detail flags it', async () => {
    const doomed = await newHead(P, admin);
    const amenity = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: doomed });
    const live = await h.get(`/properties/${P}/amenities/${amenity}`, admin);
    expect(live.body.pricing.chargeHeadUsable).toBe(true);
    await sql(h, 'UPDATE receivables.charge_head SET deleted_at = now() WHERE id = $1', [doomed]);
    await expectRefused(P, amenity, resident, 'charge_head_unusable', units['Q-1']!);
    for (const token of [admin, resident]) {
      const detail = await h.get(`/properties/${P}/amenities/${amenity}`, token);
      expect(detail.status).toBe(200);
      expect(detail.body.pricing).toMatchObject({ chargeHeadId: doomed, chargeHeadUsable: false });
    }
  });

  it('OQ-228: a paid rule written before I6 without a head: charge_head_unusable, flagged; a free rule flags null', async () => {
    const amenity = await newAmenity(P, admin, { basis: 'per_slot', standard: '150000', chargeHeadId: head18 });
    await sql(h, 'UPDATE bookings.amenity_price_rule SET charge_head_id = NULL WHERE amenity_id = $1', [amenity]);
    await expectRefused(P, amenity, resident, 'charge_head_unusable', units['Q-1']!);
    const detail = await h.get(`/properties/${P}/amenities/${amenity}`, admin);
    expect(detail.body.pricing).toMatchObject({ chargeHeadId: null, chargeHeadUsable: false });
    const free = await h.get(`/properties/${P}/amenities/${pool}`, admin);
    expect(free.body.pricing.chargeHeadUsable).toBeNull();
  });

  it('OQ-208: a property with no collecting entity in force: no_collecting_entity', async () => {
    const p = await makeProperty(h, admin, 'Quote No Entity', { noEntity: true });
    const amenity = await newAmenity(p.id, admin, {
      basis: 'per_slot',
      standard: '150000',
      chargeHeadId: await newHead(p.id, admin),
    });
    const member = await consumerFor(p.id, '+919800000973', 'Q-001', 'Slice Two No Entity');
    await expectRefused(p.id, amenity, member, 'no_collecting_entity', p.units['Q-001']!);
  });

  it('OQ-70: a taxed head under an entity without a tax registration: tax_registration_required', async () => {
    const p = await makeProperty(h, admin, 'Quote Unregistered', { taxRegistration: null });
    const amenity = await newAmenity(p.id, admin, {
      basis: 'per_slot',
      standard: '150000',
      chargeHeadId: await newHead(p.id, admin),
    });
    const member = await consumerFor(p.id, '+919800000974', 'Q-001', 'Slice Two Unregistered');
    await expectRefused(p.id, amenity, member, 'tax_registration_required', p.units['Q-001']!);
    // An untaxed head under the same entity posts (tax 0).
    const untaxed = await newAmenity(p.id, admin, {
      basis: 'per_slot',
      standard: '150000',
      chargeHeadId: await newHead(p.id, admin, { taxRateBp: 0, hsnSac: null }),
    });
    const ok = await quote(admin, p.id, bodyFor(untaxed));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ tax: '0', total: '150000' });
  });
});

describe('OQ-213 the consumer quote shows the usable credit of their own account only', () => {
  it('OQ-213: the resident quoting for their unit sees the unit account’s usable credit (the sum of its lots), not enough for the hall', async () => {
    const res = await quote(resident, P, bodyFor(hall, freshDay(), { unitId: units['Q-1'] }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectShape('BookingQuote', res.body, 'consumer quote');
    const account = (await accountOf(h, P, units['Q-1']!))!.id;
    const [lots] = await sql<{ usable: string }>(
      h,
      `SELECT COALESCE(SUM(l.original_minor - COALESCE((SELECT SUM(x.amount_minor) FROM receivables.credit_application x
                                                         WHERE x.lot_id = l.id), 0)), 0)::text AS usable
         FROM receivables.advance_credit l
        WHERE l.account_id = $1
          AND NOT EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id)`,
      [account],
    );
    expect(lots!.usable).toBe('382000');
    expect(res.body.credit).toEqual({ accountId: account, usable: '382000', coversTotal: false });
  });

  it('OQ-213: a cheaper paid amenity is covered by the same credit', async () => {
    const res = await quote(resident, P, bodyFor(oddHall, freshDay(), { unitId: units['Q-1'] }));
    expect(res.body.credit).toMatchObject({ usable: '382000', coversTotal: true });
  });

  it('OQ-213: the neighbour quoting for their own unit sees no credit of the resident (no account yet: usable 0)', async () => {
    const res = await quote(neighbour, P, bodyFor(hall, freshDay(), { unitId: units['Q-2'] }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.credit).toEqual({ accountId: null, usable: '0', coversTotal: false });
  });

  it('ADR-0012 addendum B: the neighbour naming the resident’s unit, a vacant unit or another tenant’s unit is the same 400 on unitId, no denial row, no credit', async () => {
    const betaUnit = h.ids.next();
    const answers: unknown[] = [];
    for (const unitId of [units['Q-1']!, units['Q-3']!, betaUnit]) {
      const before = Number((await denialRows(h, unitId))[0]!.n);
      const res = await quote(neighbour, P, bodyFor(hall, freshDay(), { unitId }));
      expect(res.status, unitId).toBe(400);
      expectDocumented('quoteBooking', res, 'foreign unit');
      answers.push(res.body.error.details);
      expect(JSON.stringify(res.body)).not.toMatch(/382000|credit/);
      expect(Number((await denialRows(h, unitId))[0]!.n)).toBe(before);
    }
    expect(new Set(answers.map((x) => JSON.stringify(x))).size).toBe(1);
    expect(answers[0]).toEqual([{ field: 'unitId', message: 'must name a unit you occupy in this property' }]);
  });

  it('OQ-213: without unitId, or for a free amenity, the consumer quote has credit null', async () => {
    const noUnit = await quote(resident, P, bodyFor(hall));
    expect(noUnit.status).toBe(200);
    expect(noUnit.body.credit).toBeNull();
    const free = await quote(resident, P, bodyFor(pool, freshDay(), { unitId: units['Q-1'] }));
    expect(free.body.credit).toBeNull();
  });

  it('API-08 / BKG-02: a unitId that is not a UUID is 400 VALIDATION_FAILED', async () => {
    const res = await quote(resident, P, bodyFor(hall, freshDay(), { unitId: 'Q-1' }));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('NFR-08 @isolation: another property and another tenant are the audited 404, with no credit in the answer', async () => {
    const p2Amenity = await newAmenity(a.p2, admin, {
      basis: 'per_slot',
      standard: '150000',
      chargeHeadId: await newHead(a.p2, admin),
    });
    const before2 = Number((await denialRows(h, p2Amenity))[0]!.n);
    const otherProperty = await quote(resident, a.p2, bodyFor(p2Amenity, freshDay(), { unitId: units['Q-1'] }));
    expect(otherProperty.status).toBe(404);
    expect(Number((await denialRows(h, p2Amenity))[0]!.n)).toBe(before2 + 1);

    const betaAdmin = await freshToken(h, b.admin);
    const betaBefore = Number((await denialRows(h, hall))[0]!.n);
    for (const token of [betaAdmin, await freshToken(h, b.consumer)]) {
      const res = await quote(token, P, bodyFor(hall, freshDay(), { unitId: units['Q-1'] }));
      expect(res.status, JSON.stringify(res.body)).toBe(404);
      expect(JSON.stringify(res.body)).not.toMatch(/382000|credit|usable/);
    }
    expect(Number((await denialRows(h, hall))[0]!.n)).toBe(betaBefore + 2);
    // Alpha's amenity id under Beta's own property is the audited 404 too (RLS hides it).
    const inBeta = await quote(betaAdmin, b.p1, bodyFor(hall));
    expect(inBeta.status).toBe(404);
  });
});

describe('BR-ACC-01 permission per role and API-08 fields and include', () => {
  it('BR-ACC-01: every staff role quotes the paid hall with no credit field; the consumer gets credit; no token is 401', async () => {
    for (const persona of [a.pm, a.accountant, a.frontDesk, a.auditor, a.admin]) {
      const token = await freshToken(h, persona);
      const res = await quote(token, P, bodyFor(hall, freshDay(), { unitId: units['Q-1'] }));
      expect(res.status, `${persona.role} ${JSON.stringify(res.body)}`).toBe(200);
      expect(res.body.total).toBe('677000');
      expect('credit' in res.body, persona.role).toBe(false);
    }
    const consumer = await quote(resident, P, bodyFor(hall, freshDay(), { unitId: units['Q-1'] }));
    expect('credit' in consumer.body).toBe(true);
    const anonymous = await quote(null, P, bodyFor(hall));
    expect(anonymous.status).toBe(401);
  });

  it('API-08: fields keeps only the named top-level fields; include is accepted and changes nothing', async () => {
    const day = freshDay();
    const some = await quote(resident, P, bodyFor(hall, day, { unitId: units['Q-1'] }), { fields: 'total,credit' });
    expect(some.status, JSON.stringify(some.body)).toBe(200);
    expect(Object.keys(some.body).sort()).toEqual(['credit', 'total']);
    expect(some.body).toMatchObject({ total: '677000', credit: { usable: '382000' } });
    const all = await quote(resident, P, bodyFor(hall, day, { unitId: units['Q-1'] }));
    const included = await quote(resident, P, bodyFor(hall, day, { unitId: units['Q-1'] }), { include: 'anything' });
    expect(included.status).toBe(200);
    expect(included.body).toEqual(all.body);
  });

  it('API-08: an over-long fields value is 400 VALIDATION_FAILED', async () => {
    const res = await quote(admin, P, bodyFor(hall), { fields: 'x'.repeat(501) });
    expect(res.status).toBe(400);
  });
});
