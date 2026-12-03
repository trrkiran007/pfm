import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 6 fix pass contract (BKG-06, OQ-125, ADR-0008): staff offline booking creation answers, as the I5 offline payment
 * record does, the duplicate-reference warning when a non-cash reference matches other payments of the property (a warning: the
 * booking and its payment are recorded all the same). Additive, optional, ids only; synthetic example.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id)!;
type Schema = { properties?: Record<string, unknown>; required?: string[] };
const PAYMENT = '0196f3c0-5555-7aaa-8bbb-000000000071';

describe('OQ-125 the staff offline booking answers the duplicate-reference warning', () => {
  it('OQ-125: duplicateReference holds payment ids only and is optional on the booking', () => {
    const example = route('getBooking').examples!.response as Record<string, unknown>;
    const parsed = B.BookingSchema.parse({ ...example, duplicateReference: { paymentIds: [PAYMENT] } }) as Record<
      string,
      unknown
    >;
    expect(parsed.duplicateReference).toEqual({ paymentIds: [PAYMENT] });
    expect(B.BookingSchema.safeParse({ ...example, duplicateReference: { paymentIds: ['UTR-1'] } }).success).toBe(
      false,
    );
    const schema = (doc.components?.schemas?.Booking ?? {}) as Schema;
    expect(Object.keys(schema.properties ?? {})).toContain('duplicateReference');
    expect(schema.required ?? []).not.toContain('duplicateReference');
  });
});
