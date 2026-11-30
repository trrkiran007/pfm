import type { LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { amenityVersion, putAmenityWrite } from './support/amenity';
import { startHarness, type Harness } from './support/harness';
import { denialRows } from './support/receivables-s3';
import { makeProperty, newKey, postInvoice, sql, type PropertyFixture } from './support/receivables-s2';
import { auditRows, buildWorld, type TenantWorld, type World } from './support/world';

/**
 * I6 slice 1 over HTTP and PostgreSQL (AMN-04, OQ-208, BR-MNY-02, BR-ACC-01, NFR-08). The staff price-rule write accepts and
 * returns `chargeHeadId`, the receivables charge head of the fee; the amenity detail returns it. A head that is not a live head
 * of the property (missing, deleted, another property's, another tenant's) is the same 400 on `chargeHeadId`, with no denial row
 * (the I4 rule for heads named by a line). Receivables' published BookingChargeQuery, as composition binds it for Bookings, prices
 * a fee and a deposit exactly as a posted invoice with the same lines (the slice's done-when).
 */
let h: Harness;
let w: World;
let a: TenantWorld;
let b: TenantWorld;
let fx: PropertyFixture;
let head: string;
let untaxedHead: string;
let amenity: string;

/** F11 (I6 slice 2 fix, contract-tester m2): allocation priorities from a module counter, never Math.random(). */
let nextPriority = 600;
const charge = (over: Record<string, unknown> = {}) => ({
  name: `Booking ${h.ids.next().slice(-8)}`,
  taxRateBp: 1800,
  hsnSac: '999652',
  ledgerCode: 'GL-4400',
  allocationPriority: nextPriority++,
  ...over,
});

async function newHead(propertyId: string, token: string, over: Record<string, unknown> = {}): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/charge-heads`, token, charge(over));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function newAmenity(propertyId: string, token: string): Promise<string> {
  const res = await h.post(`/properties/${propertyId}/amenities`, token, {
    name: `Party Hall ${h.ids.next().slice(-6)}`,
    category: 'Hall',
    mode: 'exclusive',
    slotMinutes: 240,
    bufferMinutes: 0,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

const rules = (propertyId: string, amenityId: string) => `/properties/${propertyId}/amenities/${amenityId}/price-rules`;
const paid = (over: Record<string, unknown> = {}) => ({
  basis: 'per_slot',
  standard: '150000',
  deposit: '500000',
  chargeHeadId: head,
  ...over,
});

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  fx = await makeProperty(h, a.admin.accessToken, 'Charge Heads');
  head = await newHead(fx.id, a.admin.accessToken);
  untaxedHead = await newHead(fx.id, a.admin.accessToken, { taxRateBp: 0, hsnSac: null });
  amenity = await newAmenity(fx.id, a.admin.accessToken);
}, 300_000);
afterAll(async () => {
  await h?.close();
});

describe('AMN-04 / OQ-208 PUT price-rules accepts and returns chargeHeadId', () => {
  it('AMN-04: a paid rule naming a live head of the property is stored and returned (200), read back on the amenity, audited', async () => {
    const res = await putAmenityWrite(h, rules(fx.id, amenity), a.admin.accessToken, paid());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ basis: 'per_slot', standard: '150000', deposit: '500000', chargeHeadId: head });
    const detail = await h.get(`/properties/${fx.id}/amenities/${amenity}`, a.admin.accessToken);
    expect(detail.status).toBe(200);
    expect(detail.body.pricing).toMatchObject({ basis: 'per_slot', chargeHeadId: head });
    const stored = await sql<{ charge_head_id: string | null }>(
      h,
      `SELECT charge_head_id FROM bookings.amenity_price_rule WHERE amenity_id = $1 AND kind = 'standard'`,
      [amenity],
    );
    expect(stored).toEqual([{ charge_head_id: head }]);
    const audit = await auditRows(h, `action = 'bookings.amenity-price-rules.set' AND entity_id = $1`, [amenity]);
    expect(audit.length).toBeGreaterThanOrEqual(1);
  });

  it('AMN-04: a free rule without a head reads chargeHeadId null; a rule written without the field reads null (additive)', async () => {
    const free = await putAmenityWrite(h, rules(fx.id, amenity), a.admin.accessToken, { basis: 'free', standard: '0' });
    expect(free.status).toBe(200);
    expect(free.body.chargeHeadId).toBeNull();
    const detail = await h.get(`/properties/${fx.id}/amenities/${amenity}`, a.admin.accessToken);
    expect(detail.body.pricing.chargeHeadId).toBeNull();
  });

  it('AMN-04: chargeHeadId that is not a UUID v7 is 400 VALIDATION_FAILED; a head on a free rule is 400', async () => {
    const bad = await putAmenityWrite(h, rules(fx.id, amenity), a.admin.accessToken, paid({ chargeHeadId: 'head-1' }));
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    const free = await putAmenityWrite(h, rules(fx.id, amenity), a.admin.accessToken, {
      basis: 'free',
      standard: '0',
      chargeHeadId: head,
    });
    expect(free.status).toBe(400);
    expect(free.body.error.details).toEqual([
      expect.objectContaining({ field: 'chargeHeadId', message: 'a free amenity has no charge head' }),
    ]);
  });

  it('OQ-208 @isolation: a missing, deleted, other-property or other-tenant head is the same 400 on chargeHeadId, no denial row, nothing stored', async () => {
    const otherProperty = await makeProperty(h, a.admin.accessToken, 'Other Heads');
    const foreign = await newHead(otherProperty.id, a.admin.accessToken);
    const betaProperty = await makeProperty(h, b.admin.accessToken, 'Beta Heads');
    const betaHead = await newHead(betaProperty.id, b.admin.accessToken);
    const deleted = await newHead(fx.id, a.admin.accessToken);
    await sql(h, 'UPDATE receivables.charge_head SET deleted_at = now() WHERE id = $1', [deleted]);
    const missing = h.ids.next();
    const before = await sql<{ charge_head_id: string | null; basis: string }>(
      h,
      `SELECT charge_head_id, basis FROM bookings.amenity_price_rule WHERE amenity_id = $1 ORDER BY kind`,
      [amenity],
    );
    const answers: unknown[] = [];
    for (const id of [missing, deleted, foreign, betaHead]) {
      const res = await putAmenityWrite(h, rules(fx.id, amenity), a.admin.accessToken, paid({ chargeHeadId: id }));
      expect(res.status, id).toBe(400);
      answers.push(res.body.error.details);
      expect(Number((await denialRows(h, id))[0]!.n)).toBe(0);
    }
    // The same answer for every reason: nothing tells a missing head from another tenant's.
    expect(new Set(answers.map((x) => JSON.stringify(x))).size).toBe(1);
    expect(answers[0]).toEqual([{ field: 'chargeHeadId', message: 'must name a charge head of this property' }]);
    const after = await sql(
      h,
      `SELECT charge_head_id, basis FROM bookings.amenity_price_rule WHERE amenity_id = $1 ORDER BY kind`,
      [amenity],
    );
    expect(after).toEqual(before);
  });

  it('BR-ACC-01: a consumer is 403 FORBIDDEN before the amenity or the head is read', async () => {
    const consumer = await putAmenityWrite(h, rules(a.p1, amenity), a.consumer.accessToken, paid());
    expect(consumer.status).toBe(403);
    expect(consumer.body.error.code).toBe('FORBIDDEN');
  });

  it("NFR-08 @isolation: another tenant's admin, a manager of another property and a wrong property path get 404 with exactly one denial row each", async () => {
    // The PUT alone (no read first): the version is the one the owner reads, so only the refused write is counted.
    const version = await amenityVersion(h, a.admin.accessToken, fx.id, amenity);
    const count = async () => Number((await denialRows(h, amenity))[0]!.n);
    const before = await count();
    const beta = await h.put(rules(fx.id, amenity), b.admin.accessToken, { ...paid(), version });
    expect(beta.status).toBe(404);
    expect((await count()) - before).toBe(1);
    // a.pm is scoped to a.p1 only: the amenity of fx is another property for them.
    const pm = await h.put(rules(fx.id, amenity), a.pm.accessToken, { ...paid(), version });
    expect(pm.status).toBe(404);
    expect((await count()) - before).toBe(2);
    // The same amenity id under another property's path is 404 with one denial row, whatever the body names.
    const wrongPath = await h.put(rules(a.p1, amenity), a.admin.accessToken, { ...paid(), version });
    expect(wrongPath.status).toBe(404);
    expect((await count()) - before).toBe(3);
    // Nothing changed: the owner still reads the same version.
    expect(await amenityVersion(h, a.admin.accessToken, fx.id, amenity)).toBe(version);
  });
});

describe('OQ-208 BookingChargeQuery over PostgreSQL equals a posted invoice with the same lines (slice 1 done-when)', () => {
  const query = () => h.built.services.bookingCharges;
  const today = () => sql<{ d: string }>(h, `SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`);

  it.each([
    [150_000, 500_000, false],
    [150_000, 500_000, true],
    [123_457, 789, true],
    [25, 25, true],
    [99_999, 0, false],
  ])(
    'BR-MNY-02: fee %s and deposit %s (round-off %s): the query tax, round-off and total equal the invoice of the same lines',
    async (fee, deposit, roundOff) => {
      const p = await makeProperty(h, a.admin.accessToken, 'Charge Equal');
      const h18 = await newHead(p.id, a.admin.accessToken);
      const settings = await h.get(`/properties/${p.id}/billing-settings`, a.admin.accessToken);
      const patched = await h.patch(`/properties/${p.id}/billing-settings`, a.admin.accessToken, {
        version: settings.body.version,
        roundOffEnabled: roundOff,
      });
      expect(patched.status, JSON.stringify(patched.body)).toBe(200);
      const onDate = (await today())[0]!.d as LocalDate;
      const priced = await query().price({
        tenantId: a.tenantId,
        propertyId: p.id,
        chargeHeadId: h18,
        feeMinor: BigInt(fee),
        depositMinor: BigInt(deposit),
        onDate,
      });
      expect(
        priced.ok,
        JSON.stringify(priced, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
      ).toBe(true);
      if (!priced.ok) return;
      const lines: unknown[] = [{ chargeHeadId: h18, description: 'Booking fee', amountMinor: fee }];
      if (deposit > 0)
        lines.push({ description: 'Refundable deposit', hsnSac: '999652', taxRateBp: 0, amountMinor: deposit });
      const unit = Object.values(p.units)[0]!;
      const inv = await postInvoice(h, a.admin.accessToken, p.id, { target: { unitId: unit }, lines }, newKey(h));
      expect(inv.status, JSON.stringify(inv.body)).toBe(201);
      expect(priced.value.subtotalMinor).toBe(BigInt(inv.body.subtotalMinor));
      expect(priced.value.taxMinor).toBe(BigInt(inv.body.taxMinor));
      expect(priced.value.roundOffMinor).toBe(BigInt(inv.body.roundOffMinor));
      expect(priced.value.totalMinor).toBe(BigInt(inv.body.totalMinor));
      expect(priced.value.collectingEntityId).toBe(p.entityId);
    },
  );

  it('OQ-208 / OQ-70: a taxed fee under an entity without a tax registration is refused, typed, before anything is written', async () => {
    const p = await makeProperty(h, a.admin.accessToken, 'Charge Unregistered', { taxRegistration: null });
    const h18 = await newHead(p.id, a.admin.accessToken);
    const h0 = await newHead(p.id, a.admin.accessToken, { taxRateBp: 0, hsnSac: null });
    const onDate = (await today())[0]!.d as LocalDate;
    const writesBefore = await sql<{ n: string }>(h, 'SELECT count(*)::text AS n FROM audit.audit_log');
    const taxed = await query().price({
      tenantId: a.tenantId,
      propertyId: p.id,
      chargeHeadId: h18,
      feeMinor: 150_000n,
      depositMinor: 500_000n,
      onDate,
    });
    expect(taxed.ok).toBe(false);
    if (!taxed.ok) {
      expect(taxed.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
      expect(taxed.error.details).toEqual([
        { field: 'reason', code: 'tax_registration_required', message: expect.any(String) },
      ]);
    }
    const untaxed = await query().price({
      tenantId: a.tenantId,
      propertyId: p.id,
      chargeHeadId: h0,
      feeMinor: 150_000n,
      depositMinor: 500_000n,
      onDate,
    });
    expect(untaxed.ok && untaxed.value.totalMinor).toBe(650_000n);
    expect(await sql<{ n: string }>(h, 'SELECT count(*)::text AS n FROM audit.audit_log')).toEqual(writesBefore);
  });

  it("NFR-08 @isolation: the query in another tenant's or another property's context answers nothing of this property's heads", async () => {
    const onDate = (await today())[0]!.d as LocalDate;
    for (const ctx of [
      { tenantId: b.tenantId, propertyId: fx.id },
      { tenantId: a.tenantId, propertyId: a.p1 },
    ]) {
      const r = await query().price({ ...ctx, chargeHeadId: head, feeMinor: 100n, depositMinor: 0n, onDate });
      expect(r.ok).toBe(false);
      if (!r.ok)
        expect(r.error.details).toEqual([
          { field: 'reason', code: 'charge_head_unusable', message: expect.any(String) },
        ]);
      expect(await query().usableChargeHeads(ctx.tenantId, ctx.propertyId, [head, untaxedHead])).toEqual(new Set());
    }
    expect(await query().usableChargeHeads(a.tenantId, fx.id, [head, untaxedHead])).toEqual(
      new Set([head, untaxedHead]),
    );
  });
});

describe('I6-S1 fix: AMN-04 / OQ-208 a paid rule needs a charge head; absent keeps, null clears (F1, F2)', () => {
  const stored = (am: string) =>
    sql<{ kind: string; charge_head_id: string | null; amount_minor: string }>(
      h,
      `SELECT kind, charge_head_id, amount_minor::text FROM bookings.amenity_price_rule WHERE amenity_id = $1 ORDER BY kind, id`,
      [am],
    );
  const audits = async (am: string) =>
    (await auditRows(h, `action = 'bookings.amenity-price-rules.set' AND entity_id = $1`, [am])).length;

  it.each([
    ['per_slot', '150000'],
    ['per_hour', '30000'],
  ])(
    'AMN-04 / OQ-208 / F1: a paid %s rule with a null or absent head is 422 CHARGE_HEAD_REQUIRED and nothing is written',
    async (basis, standard) => {
      const fresh = await newAmenity(fx.id, a.admin.accessToken);
      const version = await amenityVersion(h, a.admin.accessToken, fx.id, fresh);
      const rowsBefore = await stored(fresh);
      for (const body of [
        { basis, standard, chargeHeadId: null },
        { basis, standard },
      ]) {
        const res = await h.put(rules(fx.id, fresh), a.admin.accessToken, { ...body, version });
        expect(res.status, JSON.stringify(res.body)).toBe(422);
        expect(res.body.error.code).toBe('CHARGE_HEAD_REQUIRED');
        expect(res.body.error.details).toEqual([
          expect.objectContaining({ field: 'chargeHeadId', message: 'is required for a paid rule' }),
        ]);
      }
      expect(await stored(fresh)).toEqual(rowsBefore);
      expect(await amenityVersion(h, a.admin.accessToken, fx.id, fresh)).toBe(version);
      expect(await audits(fresh)).toBe(0);
    },
  );

  it("AMN-04 / OQ-208 / F1 @isolation: another property's amenity with a paid headless body is 404 with one denial row, not 422", async () => {
    const version = await amenityVersion(h, a.admin.accessToken, fx.id, amenity);
    const before = Number((await denialRows(h, amenity))[0]!.n);
    const res = await h.put(rules(a.p1, amenity), a.admin.accessToken, {
      basis: 'per_slot',
      standard: '150000',
      chargeHeadId: null,
      version,
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(Number((await denialRows(h, amenity))[0]!.n) - before).toBe(1);
  });

  it('AMN-04 / OQ-208 / F2: an absent chargeHeadId keeps the stored head; null clears it (422 on a paid rule); a free rule keeps none', async () => {
    const fresh = await newAmenity(fx.id, a.admin.accessToken);
    const first = await putAmenityWrite(h, rules(fx.id, fresh), a.admin.accessToken, paid());
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const kept = await putAmenityWrite(h, rules(fx.id, fresh), a.admin.accessToken, {
      basis: 'per_slot',
      standard: '175000',
    });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body).toMatchObject({ standard: '175000', chargeHeadId: head });
    expect((await stored(fresh)).find((r) => r.kind === 'standard')).toMatchObject({
      charge_head_id: head,
      amount_minor: '175000',
    });
    const cleared = await putAmenityWrite(h, rules(fx.id, fresh), a.admin.accessToken, paid({ chargeHeadId: null }));
    expect(cleared.status).toBe(422);
    expect(cleared.body.error.code).toBe('CHARGE_HEAD_REQUIRED');
    expect((await stored(fresh)).find((r) => r.kind === 'standard')?.charge_head_id).toBe(head);
    const free = await putAmenityWrite(h, rules(fx.id, fresh), a.admin.accessToken, { basis: 'free', standard: '0' });
    expect(free.status).toBe(200);
    expect(free.body.chargeHeadId).toBeNull();
    expect((await stored(fresh)).every((r) => r.charge_head_id === null)).toBe(true);
  });
});

describe('I6-S1 fix: AMN-04 / OQ-208 price-rule permissions, head ids and the audit row (F12)', () => {
  it('BR-ACC-01 / F12: an accountant, a front desk and an auditor are 403 FORBIDDEN and nothing changes', async () => {
    const p1Head = await newHead(a.p1, a.admin.accessToken);
    const p1Amenity = await newAmenity(a.p1, a.admin.accessToken);
    const version = await amenityVersion(h, a.admin.accessToken, a.p1, p1Amenity);
    for (const [role, token] of [
      ['accountant', a.accountant.accessToken],
      ['front desk', a.frontDesk.accessToken],
      ['auditor', a.auditor.accessToken],
    ] as const) {
      const res = await h.put(rules(a.p1, p1Amenity), token, { ...paid({ chargeHeadId: p1Head }), version });
      expect(res.status, role).toBe(403);
      expect(res.body.error.code, role).toBe('FORBIDDEN');
      expect(JSON.stringify(res.body), role).not.toContain(p1Head);
    }
    expect(await amenityVersion(h, a.admin.accessToken, a.p1, p1Amenity)).toBe(version);
  });

  it.each([
    ['upper case', () => head.toUpperCase()],
    ['a UUID v4', () => '3b241101-e2bb-4255-8caf-4136c566a962'],
    ['the nil UUID', () => '00000000-0000-0000-0000-000000000000'],
  ])(
    'AMN-04 / F12: a chargeHeadId that is %s is 400 VALIDATION_FAILED, nothing stored, no denial row',
    async (_l, id) => {
      const before = await sql(
        h,
        `SELECT charge_head_id, basis FROM bookings.amenity_price_rule WHERE amenity_id = $1 ORDER BY kind`,
        [amenity],
      );
      const res = await putAmenityWrite(h, rules(fx.id, amenity), a.admin.accessToken, paid({ chargeHeadId: id() }));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.details).toEqual([expect.objectContaining({ field: 'chargeHeadId' })]);
      expect(Number((await denialRows(h, id()))[0]!.n)).toBe(0);
      expect(
        await sql(
          h,
          `SELECT charge_head_id, basis FROM bookings.amenity_price_rule WHERE amenity_id = $1 ORDER BY kind`,
          [amenity],
        ),
      ).toEqual(before);
    },
  );

  it('ADM-01 / F12: the audit row of a price-rule write carries the head before and after', async () => {
    const fresh = await newAmenity(fx.id, a.admin.accessToken);
    expect((await putAmenityWrite(h, rules(fx.id, fresh), a.admin.accessToken, paid())).status).toBe(200);
    expect(
      (await putAmenityWrite(h, rules(fx.id, fresh), a.admin.accessToken, paid({ chargeHeadId: untaxedHead }))).status,
    ).toBe(200);
    const rows = await auditRows(h, `action = 'bookings.amenity-price-rules.set' AND entity_id = $1`, [fresh]);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.before).toMatchObject({ chargeHeadId: null });
    expect(rows[0]!.after).toMatchObject({ chargeHeadId: head });
    expect(rows[1]!.before).toMatchObject({ chargeHeadId: head });
    expect(rows[1]!.after).toMatchObject({ chargeHeadId: untaxedHead });
  });
});

describe('I6-S1 fix: OQ-208 BookingChargeQuery over PostgreSQL (F4, F7, F10, F12)', () => {
  const query = () => h.built.services.bookingCharges;
  const today = async () =>
    (await sql<{ d: string }>(h, `SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d`))[0]!.d as LocalDate;

  it("OQ-67 / F12: an onDate before the collecting entity's start is refused no_collecting_entity, typed", async () => {
    const r = await query().price({
      tenantId: a.tenantId,
      propertyId: fx.id,
      chargeHeadId: head,
      feeMinor: 150_000n,
      depositMinor: 0n,
      onDate: '2000-01-01' as LocalDate,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
      expect(r.error.details).toEqual([expect.objectContaining({ field: 'reason', code: 'no_collecting_entity' })]);
    }
  });

  it('OQ-208 / F10: a malformed head id is a typed refusal over PostgreSQL, never a throw; usableChargeHeads skips it', async () => {
    const onDate = await today();
    for (const id of ['not-a-uuid', head.toUpperCase()]) {
      const r = await query().price({
        tenantId: a.tenantId,
        propertyId: fx.id,
        chargeHeadId: id,
        feeMinor: 100n,
        depositMinor: 0n,
        onDate,
      });
      expect(r.ok, id).toBe(false);
      if (!r.ok) expect(r.error.details).toEqual([expect.objectContaining({ code: 'charge_head_unusable' })]);
    }
    expect(await query().usableChargeHeads(a.tenantId, fx.id, ['not-a-uuid', head])).toEqual(new Set([head]));
  });

  it("OQ-208 / F4: the fee line carries the head's HSN/SAC and description; a zero fee with a deposit reads no head (F5)", async () => {
    const onDate = await today();
    const r = await query().price({
      tenantId: a.tenantId,
      propertyId: fx.id,
      chargeHeadId: head,
      feeMinor: 150_000n,
      depositMinor: 500_000n,
      onDate,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const heads = await sql<{ name: string }>(h, 'SELECT name FROM receivables.charge_head WHERE id = $1', [head]);
    expect(r.value.fee).toMatchObject({ hsnSac: '999652', description: heads[0]!.name });
    expect(r.value.collectingEntityId).toBe(fx.entityId);
    const depositOnly = await query().price({
      tenantId: a.tenantId,
      propertyId: fx.id,
      chargeHeadId: h.ids.next(),
      feeMinor: 0n,
      depositMinor: 500_000n,
      onDate,
    });
    expect(depositOnly.ok && depositOnly.value.totalMinor).toBe(500_000n);
  });
});
