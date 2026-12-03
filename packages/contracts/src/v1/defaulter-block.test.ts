import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 7 contract (BR-BKG-06, AMN-05, OQ-219, OQ-20, ADR-0008): the defaulter block. Staff creating a booking over the block
 * name `defaulterOverrideReason` (1 to 300 characters after trimming; consumers sending it are refused by the server with 403).
 * The quote answers, additively and only while the amenity's block is on, `defaulter { blocked, daysOverdue }` (days only: no
 * amounts, no invoice numbers); a staff quote may name the member (`memberId`) in a property without units. A staff read of a
 * booking created over the block shows `defaulterOverrideReason`; consumer reads never do. Creation documents 422
 * BOOKING_DEFAULTER_BLOCKED. Additive only; synthetic examples.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id)!;
type Schema = { properties?: Record<string, unknown>; required?: string[] };
const AMENITY = '0196f3c0-5555-7aaa-8bbb-000000000003';
const MEMBER = '0196f3c0-3333-7ddd-8eee-000000000003';
const base = { amenityId: AMENITY, startsAt: ['2026-12-07T03:30:00Z'], acceptedTermsHash: 'a'.repeat(64) };

describe('BR-BKG-06 / OQ-219 the creation body takes the staff override reason', () => {
  it('OQ-219: a reason of 1 to 300 characters parses; absent and null still parse', () => {
    expect(
      B.CreateBookingBody.parse({ ...base, memberId: MEMBER, defaulterOverrideReason: 'Paid at the desk' }),
    ).toMatchObject({ defaulterOverrideReason: 'Paid at the desk' });
    expect(
      B.CreateBookingBody.parse({ ...base, defaulterOverrideReason: 'r'.repeat(300) }).defaulterOverrideReason,
    ).toHaveLength(300);
    expect('defaulterOverrideReason' in B.CreateBookingBody.parse(base)).toBe(false);
    expect(B.CreateBookingBody.parse({ ...base, defaulterOverrideReason: null }).defaulterOverrideReason).toBeNull();
  });

  it('OQ-219: an empty or a 301-character reason, or a non-string, is refused', () => {
    for (const r of ['', 'r'.repeat(301), 42])
      expect(B.CreateBookingBody.safeParse({ ...base, defaulterOverrideReason: r }).success, String(r)).toBe(false);
  });

  it('OQ-219: the OpenAPI CreateBooking documents the optional reason', () => {
    const schema = (doc.components?.schemas?.CreateBooking ?? {}) as Schema;
    expect(Object.keys(schema.properties ?? {})).toContain('defaulterOverrideReason');
    expect(schema.required ?? []).not.toContain('defaulterOverrideReason');
  });
});

describe('BR-BKG-06 / AMN-05 the quote shows the defaulter status while the block is on', () => {
  it('BR-BKG-06: defaulter { blocked, daysOverdue } parses, daysOverdue may be null; absent still parses', () => {
    const example = route('quoteBooking').examples!.response as Record<string, unknown>;
    expect(B.QuoteResponse.parse({ ...example, defaulter: { blocked: true, daysOverdue: 31 } }).defaulter).toEqual({
      blocked: true,
      daysOverdue: 31,
    });
    expect(B.QuoteResponse.parse({ ...example, defaulter: { blocked: true, daysOverdue: null } }).defaulter).toEqual({
      blocked: true,
      daysOverdue: null,
    });
    expect(B.QuoteResponse.parse({ ...example, defaulter: null }).defaulter).toBeNull();
    expect('defaulter' in B.QuoteResponse.parse(example)).toBe(false);
  });

  it('ADR-0008: the OpenAPI defaulter object holds only blocked and daysOverdue (no amounts, no numbers) and is optional', () => {
    const quote = (doc.components?.schemas?.BookingQuote ?? {}) as Schema;
    expect(Object.keys(quote.properties ?? {})).toContain('defaulter');
    expect(quote.required ?? []).not.toContain('defaulter');
    const d = (doc.components?.schemas?.BookingQuoteDefaulter ?? {}) as Schema;
    // F7: plus `reason` (overdue or unavailable), never an amount or a number.
    expect(Object.keys(d.properties ?? {}).sort()).toEqual(['blocked', 'daysOverdue', 'reason']);
  });

  it('OQ-20: a staff quote may name the member; a malformed id is refused', () => {
    expect(B.QuoteBody.parse({ amenityId: AMENITY, startsAt: base.startsAt, memberId: MEMBER }).memberId).toBe(MEMBER);
    expect(B.QuoteBody.safeParse({ amenityId: AMENITY, startsAt: base.startsAt, memberId: 'nope' }).success).toBe(
      false,
    );
  });
});

describe('BR-BKG-06 / OQ-219 staff reads show the override reason', () => {
  it('OQ-219: the booking may carry defaulterOverrideReason (optional, never required)', () => {
    const example = route('getBooking').examples!.response as Record<string, unknown>;
    expect(B.BookingSchema.parse({ ...example, defaulterOverrideReason: 'Paid at the desk' })).toMatchObject({
      defaulterOverrideReason: 'Paid at the desk',
    });
    const schema = (doc.components?.schemas?.Booking ?? {}) as Schema;
    expect(Object.keys(schema.properties ?? {})).toContain('defaulterOverrideReason');
    expect(schema.required ?? []).not.toContain('defaulterOverrideReason');
  });

  it('BR-BKG-06: creation documents 422 BOOKING_DEFAULTER_BLOCKED and the block in its description', () => {
    const create = route('createBooking');
    expect(create.codes?.[422]).toEqual(expect.arrayContaining(['BOOKING_DEFAULTER_BLOCKED']));
    expect(create.codes?.[403]).toEqual(expect.arrayContaining(['FORBIDDEN']));
    expect(create.description).toContain('BR-BKG-06');
    expect(create.description).toContain('defaulterOverrideReason');
  });
});
