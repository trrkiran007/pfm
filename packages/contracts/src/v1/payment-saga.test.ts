import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 4 contract (OQ-213, OQ-236, R11, BKG-04, ADR-0007): `POST .../bookings/{bookingId}/pay-from-credit` (Idempotency-Key,
 * 200) pays the consumer's held account-credit booking from the account's usable credit and answers the booking (confirmed, or
 * pending approval on a staff-approval amenity), documenting 422 INSUFFICIENT_CREDIT and BOOKING_ACCOUNT_NOT_VISIBLE, 409
 * HOLD_EXPIRED, INVALID_STATE and COLLECTING_ENTITY_CHANGED; the body is an empty strict object. Creation documents that
 * account_credit is held now. Additive only; synthetic examples.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id);
type Op = { responses?: Record<string, unknown>; requestBody?: unknown };
const op = (id: string): Op => {
  const r = route(id)!;
  return (doc.paths?.[`${API_BASE_PATH}${r.path}`] as Record<string, Op>)[r.method]!;
};

describe('OQ-213 POST /properties/{propertyId}/bookings/{bookingId}/pay-from-credit', () => {
  it('OQ-213 / ADR-0007: the route is documented, idempotent, answers 200 with the booking', () => {
    const r = route('payBookingFromCredit');
    expect(r).toBeDefined();
    expect(r!.method).toBe('post');
    expect(r!.path).toBe('/properties/{propertyId}/bookings/{bookingId}/pay-from-credit');
    expect(r!.status).toBe(200);
    expect(r!.idempotent).toBe(true);
    expect(Object.keys(op('payBookingFromCredit').responses ?? {})).toEqual(
      expect.arrayContaining(['200', '400', '403', '404', '409', '422']),
    );
  });

  it('OQ-213 / OQ-236 / R11: the refusals are documented with their stable codes', () => {
    const codes = route('payBookingFromCredit')!.codes!;
    expect(codes[422]).toEqual(expect.arrayContaining(['INSUFFICIENT_CREDIT', 'BOOKING_ACCOUNT_NOT_VISIBLE']));
    expect(codes[409]).toEqual(expect.arrayContaining(['HOLD_EXPIRED', 'INVALID_STATE', 'COLLECTING_ENTITY_CHANGED']));
    expect(codes[403]).toEqual(expect.arrayContaining(['FORBIDDEN', 'MODULE_DISABLED']));
    expect(codes[404]).toEqual(['NOT_FOUND']);
  });

  it('OQ-213: the body is an empty strict object; the example answer is a confirmed account-credit booking', () => {
    expect(B.PayBookingFromCreditBody.parse({})).toEqual({});
    expect(B.PayBookingFromCreditBody.safeParse({ amount: '1' }).success).toBe(false);
    const example = route('payBookingFromCredit')!.examples!.response as Record<string, unknown>;
    expect(B.BookingSchema.parse(example)).toMatchObject({ status: 'confirmed', paymentOption: 'account_credit' });
  });

  it('OQ-213: creation documents that an account-credit selection is held for pay from credit', () => {
    expect(route('createBooking')!.description).toContain('pay-from-credit');
  });
});
