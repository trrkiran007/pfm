import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 10 fix contract (R37 / OQ-308, R38 / OQ-309, OQ-307). Additive only: the booking answer may carry `paymentDecision`
 * (pending | placed | unplaced, no amounts) on the single reads of a paid booking, and `depositRelease.mode` (manual | automatic)
 * on the staff read of a booking with a deposit; both optional, so every earlier answer still parses unchanged. OQ-307: the
 * staff quote's `memberId` description says the staff quote needs it for the defaulter status. Synthetic only.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id)!;
type Schema = {
  properties?: Record<string, Schema>;
  required?: string[];
  enum?: string[];
  description?: string;
  allOf?: Schema[];
  $ref?: string;
  nullable?: boolean;
  anyOf?: Schema[];
};
const schemas = (doc.components?.schemas ?? {}) as Record<string, Schema>;
const example = () => route('getBooking').examples!.response as Record<string, unknown>;
const held = {
  state: 'held',
  held: '500000',
  released: null,
  deducted: null,
  decidedBy: null,
  decidedAt: null,
};

/** Every property a schema object names, following $ref and allOf. */
function propertiesOf(s: Schema | undefined): Record<string, Schema> {
  if (!s) return {};
  if (s.$ref) return propertiesOf(schemas[s.$ref.split('/').pop()!]);
  const own = s.properties ?? {};
  return Object.assign({}, ...(s.allOf ?? []).map(propertiesOf), ...(s.anyOf ?? []).map(propertiesOf), own);
}

describe('R37 / OQ-308 / BR-BKG-03 paymentDecision on the booking answer', () => {
  it('R37: pending, placed and unplaced parse; any other value is refused; absent still parses', () => {
    for (const d of ['pending', 'placed', 'unplaced'])
      expect(B.BookingSchema.parse({ ...example(), paymentDecision: d }).paymentDecision).toBe(d);
    expect(B.BookingSchema.safeParse({ ...example(), paymentDecision: 'confirmed' }).success).toBe(false);
    expect('paymentDecision' in B.BookingSchema.parse(example())).toBe(false);
  });

  it('R37: the OpenAPI Booking names paymentDecision as an optional enum (no amounts)', () => {
    const p = propertiesOf(schemas.Booking).paymentDecision;
    expect(p).toBeDefined();
    expect(p!.enum).toEqual(['pending', 'placed', 'unplaced']);
    expect(schemas.Booking!.required ?? []).not.toContain('paymentDecision');
    expect(p!.description).toMatch(/BR-BKG-03/);
  });
});

describe('R38 / OQ-309 / BKG-12 depositRelease.mode on the staff booking read', () => {
  it('R38: manual and automatic parse; any other value is refused; absent still parses', () => {
    for (const mode of ['manual', 'automatic'])
      expect(B.BookingSchema.parse({ ...example(), depositRelease: { ...held, mode } }).depositRelease).toEqual({
        ...held,
        mode,
      });
    expect(B.BookingSchema.safeParse({ ...example(), depositRelease: { ...held, mode: 'later' } }).success).toBe(false);
    expect('mode' in B.BookingSchema.parse({ ...example(), depositRelease: held }).depositRelease!).toBe(false);
  });

  it('R38: the OpenAPI deposit of the booking names mode as an optional enum; the slice 8 BookingDeposit is unchanged', () => {
    const deposit = propertiesOf(schemas.Booking).depositRelease;
    const mode = propertiesOf(deposit).mode;
    expect(mode?.enum).toEqual(['manual', 'automatic']);
    expect(mode?.description).toMatch(/bkg\.deposit_release/);
    expect(Object.keys(schemas.BookingDeposit?.properties ?? {})).not.toContain('mode');
  });
});

describe('OQ-307 / BR-BKG-06 the staff quote memberId description', () => {
  it('OQ-307: memberId is what a staff quote reads the defaulter status for, with the unit or alone; without it none is shown', () => {
    const text = propertiesOf(schemas.BookingQuoteRequest).memberId?.description ?? '';
    expect(text).toContain('OQ-307');
    expect(text).toMatch(/with `unitId`/);
    expect(text).toMatch(/without units/);
    expect(text).toMatch(/`defaulter` is null/);
    expect(text).not.toMatch(/when a unit is named/);
  });
});
