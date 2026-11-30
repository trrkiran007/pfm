import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import { AmenityDetailSchema, QuoteBody, QuoteQuery, QuoteResponse } from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 2 contract (BKG-02, AMN-04, OQ-208, OQ-213, OQ-228, OQ-232, API-08): the quote answers the charge Receivables
 * priced (tax, a signed round-off, the charge head's HSN/SAC and line description, the entity) and, for a consumer, the usable
 * credit of the account; the request may name the unit; `fields` and `include` are read parameters. A refusal is a documented
 * 422 BOOKING_CHARGE_NOT_POSTABLE on the quote and on creation. The amenity detail flags an unusable head. Additive only.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id)!;
const op = (id: string) => {
  const r = route(id);
  return (
    doc.paths?.[`${API_BASE_PATH}${r.path}`] as Record<
      string,
      { responses?: Record<string, { description?: string }>; parameters?: { name: string; in: string }[] }
    >
  )[r.method]!;
};
const UNIT = '0196f3c0-5555-7aaa-8bbb-0000000000d1';
const AMENITY = '0196f3c0-5555-7aaa-8bbb-000000000003';

describe('BKG-02 / OQ-208 the quote contract carries the priced charge', () => {
  it('BKG-02: the documented quote example is a paid quote with tax, round-off, charge facts, terms version and credit', () => {
    const example = route('quoteBooking').examples!.response as Record<string, unknown>;
    expect(QuoteResponse.safeParse(example).success).toBe(true);
    expect(example).toMatchObject({ requiresPayment: true, termsVersion: 2 });
    expect(example.charge).toMatchObject({ taxRateBp: 1800, hsnSac: expect.any(String) });
    expect(example.credit).toMatchObject({ coversTotal: expect.any(Boolean) });
  });

  it('BR-MNY-02: the round-off may be negative; money elsewhere stays unsigned paise', () => {
    const example = route('quoteBooking').examples!.response as Record<string, unknown>;
    expect(QuoteResponse.parse({ ...example, roundOff: '-40' }).roundOff).toBe('-40');
    expect(QuoteResponse.safeParse({ ...example, tax: '-1' }).success).toBe(false);
  });

  it('BKG-02: a free quote has charge null, termsVersion 1 and may omit credit (staff)', () => {
    const example = route('quoteBooking').examples!.response as Record<string, unknown>;
    const { credit: _credit, ...staff } = example;
    const free = QuoteResponse.parse({ ...staff, charge: null, termsVersion: 1, roundOff: '0' });
    expect(free).toMatchObject({ charge: null, termsVersion: 1 });
    expect('credit' in free).toBe(false);
    expect(QuoteResponse.parse({ ...example, credit: null }).credit).toBeNull();
  });

  it('OQ-20 / OQ-213: the request may name the unit (a UUID v7 or null); anything else is refused', () => {
    const base = { amenityId: AMENITY, startsAt: ['2026-12-07T03:30:00Z'] };
    expect(QuoteBody.parse({ ...base, unitId: UNIT }).unitId).toBe(UNIT);
    expect(QuoteBody.parse({ ...base, unitId: null }).unitId).toBeNull();
    expect('unitId' in QuoteBody.parse(base)).toBe(false);
    expect(QuoteBody.safeParse({ ...base, unitId: 'unit-1' }).success).toBe(false);
  });

  it('API-08: the quote takes fields and include as query parameters', () => {
    expect(QuoteQuery.parse({ fields: 'total,credit', include: 'x' })).toEqual({
      fields: 'total,credit',
      include: 'x',
    });
    const names = (op('quoteBooking').parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(['fields', 'include']));
  });

  it('OQ-232: 422 BOOKING_CHARGE_NOT_POSTABLE is a documented code of the quote and of creation', () => {
    expect(route('quoteBooking').codes?.[422]).toEqual(expect.arrayContaining(['BOOKING_CHARGE_NOT_POSTABLE']));
    expect(route('createBooking').codes?.[422]).toEqual(
      expect.arrayContaining(['BOOKING_CHARGE_NOT_POSTABLE', 'PAID_BOOKING_NOT_AVAILABLE']),
    );
    expect(op('quoteBooking').responses?.['422']?.description).toContain('BOOKING_CHARGE_NOT_POSTABLE');
  });

  it('OQ-228: the amenity detail pricing flags whether the charge head is usable (boolean or null)', () => {
    const example = route('getAmenity').examples!.response as { pricing: Record<string, unknown> };
    expect(example.pricing.chargeHeadUsable).toBe(true);
    expect(AmenityDetailSchema.safeParse(example).success).toBe(true);
    const free = { ...example, pricing: { ...example.pricing, chargeHeadUsable: null } };
    expect(AmenityDetailSchema.safeParse(free).success).toBe(true);
  });
});

describe('I6 slice 2 fix: the quote and creation document the fixed behaviour', () => {
  const description = (id: string) => route(id).description ?? '';
  const schemaDescription = (schema: unknown) =>
    (schema as { _def?: { openapi?: { metadata?: { description?: string } } } })._def?.openapi?.metadata?.description ??
    '';

  it.each(['quoteBooking', 'createBooking'])(
    'R12 / F2: %s documents 403 MODULE_DISABLED for a paid amenity with billing disabled',
    (id) => {
      expect(route(id).codes?.[403]).toEqual(expect.arrayContaining(['MODULE_DISABLED']));
      expect(description(id)).toMatch(/billing module is disabled[^.]*403 MODULE_DISABLED/);
    },
  );

  it.each(['quoteBooking', 'createBooking'])(
    'F6: %s documents the internal 500 BOOKING_CHARGE_INVARIANT (a price that does not match the quote)',
    (id) => {
      expect(route(id).codes?.[500]).toEqual(['BOOKING_CHARGE_INVARIANT']);
      expect(op(id).responses?.['500']?.description).toContain('BOOKING_CHARGE_INVARIANT');
      expect(description(id)).toContain('500 BOOKING_CHARGE_INVARIANT');
    },
  );

  it.each(['quoteBooking', 'createBooking'])(
    'F9: %s documents 422 BOOKING_AMOUNT_TOO_LARGE (an amount beyond 9,999,999,999 paise)',
    (id) => {
      expect(route(id).codes?.[422]).toEqual(expect.arrayContaining(['BOOKING_AMOUNT_TOO_LARGE']));
      expect(description(id)).toContain('9999999999');
    },
  );

  it('F4: creation documents that slot decisions come before a price refusal', () => {
    expect(description('createBooking')).toMatch(/slot decisions[^.]*before[^.]*BOOKING_CHARGE_NOT_POSTABLE/);
  });

  it('F1 / F5: the quote documents the first slot day for the unit and that Receivables decides the credit shown', () => {
    expect(description('quoteBooking')).toContain('first slot');
    expect(description('quoteBooking')).toMatch(/Receivables decides/);
  });

  it('F10: chargeHeadUsable means the head is live, not that the amenity can be quoted', () => {
    const shape = AmenityDetailSchema.shape.pricing.shape as Record<string, unknown>;
    const text = schemaDescription(shape.chargeHeadUsable);
    expect(text).toContain('live charge head');
    expect(text).toMatch(/does not say the amenity can be quoted/);
  });

  it('F10: the quote total is documented as the sum of the lines plus roundOff', () => {
    const shape = QuoteResponse.shape as Record<string, unknown>;
    expect(schemaDescription(shape.total)).toMatch(/sum of `lines` plus `roundOff`/);
  });

  it('F3: terms version 2 is documented to cover the line description and the round-off setting', () => {
    const shape = QuoteResponse.shape as Record<string, unknown>;
    expect(schemaDescription(shape.termsVersion)).toMatch(/line description/);
    expect(schemaDescription(shape.termsVersion)).toMatch(/round-off setting/);
  });
});
