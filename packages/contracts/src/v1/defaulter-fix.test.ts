import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 7 fix pass contract (BR-BKG-06, AMN-05, OQ-219, OQ-289). F6: the creation body counts the override reason as the
 * domain and the 0092 column do: trimmed, 1 to 300 code points (300 characters between spaces, 300 emoji pass; blank or 301 do
 * not). F7: while blocked the quote's defaulter says why: `reason` overdue or unavailable (an outage is never shown as debt), with
 * a synthetic example. F12 (OQ-289, R31): creating or updating an amenity documents 422 DEFAULTER_BLOCK_NEEDS_BILLING (the block
 * cannot be turned on while billing is off). Additive only; synthetic values.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id)!;
const AMENITY = '0196f3c0-5555-7aaa-8bbb-000000000003';
const base = { amenityId: AMENITY, startsAt: ['2026-12-07T03:30:00Z'], acceptedTermsHash: 'a'.repeat(64) };
const parses = (r: unknown) => B.CreateBookingBody.safeParse({ ...base, defaulterOverrideReason: r }).success;

describe('F6 / OQ-219 the override reason is counted as the domain counts it (trimmed code points, 1 to 300)', () => {
  it('OQ-219 (PROBE-14): 300 characters with surrounding spaces parse; the body keeps them for the domain to trim', () => {
    const raw = `  ${'r'.repeat(300)}  `;
    expect(B.CreateBookingBody.parse({ ...base, defaulterOverrideReason: raw }).defaulterOverrideReason).toBe(raw);
  });

  it('OQ-219 (PROBE-15): 300 non-BMP characters (600 UTF-16 units) parse; 301 do not', () => {
    expect(parses('\u{1F600}'.repeat(300))).toBe(true);
    expect(parses('\u{1F600}'.repeat(301))).toBe(false);
  });

  it('OQ-219: blank, empty and 301 characters after trimming are refused', () => {
    for (const r of ['', '   ', `  ${'r'.repeat(301)}  `]) expect(parses(r), JSON.stringify(r.length)).toBe(false);
  });
});

describe('F7 / BR-BKG-06 the quote defaulter says why it is blocked', () => {
  it('F7: reason overdue or unavailable parses; anything else does not; it stays optional', () => {
    const example = route('quoteBooking').examples!.response as Record<string, unknown>;
    for (const reason of ['overdue', 'unavailable'])
      expect(
        B.QuoteResponse.parse({ ...example, defaulter: { blocked: true, daysOverdue: null, reason } }).defaulter,
      ).toMatchObject({ reason });
    expect(
      B.QuoteResponse.safeParse({ ...example, defaulter: { blocked: true, daysOverdue: 3, reason: 'debt' } }).success,
    ).toBe(false);
    expect(B.QuoteResponse.parse({ ...example, defaulter: { blocked: false, daysOverdue: 0 } }).defaulter).toEqual({
      blocked: false,
      daysOverdue: 0,
    });
  });

  it('F7: the OpenAPI enum and a synthetic example of a blocked quote', () => {
    const d = (doc.components?.schemas?.BookingQuoteDefaulter ?? {}) as {
      properties?: Record<string, { enum?: string[] }>;
      required?: string[];
      example?: unknown;
    };
    expect(d.properties?.reason?.enum).toEqual(['overdue', 'unavailable']);
    expect(d.required ?? []).not.toContain('reason');
    expect(d.example).toEqual({ blocked: true, daysOverdue: 12, reason: 'overdue' });
  });
});

describe('F12 / OQ-289 the defaulter block needs billing', () => {
  it.each(['createAmenity', 'updateAmenity'])(
    'OQ-289: %s documents 422 DEFAULTER_BLOCK_NEEDS_BILLING and says why',
    (id) => {
      expect(route(id).codes?.[422]).toEqual(expect.arrayContaining(['DEFAULTER_BLOCK_NEEDS_BILLING']));
      expect(route(id).description).toContain('OQ-289');
    },
  );

  it('OQ-289: the quote and creation say the block does not apply while billing is off', () => {
    expect(route('quoteBooking').description).toContain('OQ-289');
    expect(route('createBooking').description).toContain('OQ-289');
  });
});
