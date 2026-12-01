import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 3 contract (BKG-04, PAY-01, OQ-40, OQ-218, OQ-229, OQ-235, BR-PAY-09, API-08): the creation body names the payment
 * option; the booking answers its hold expiry, payment option, round-off, total and charge snapshot (with the priced day);
 * `POST .../bookings/{bookingId}/payment-order` (Idempotency-Key, 201) answers the hosted checkout data only (provider, public key
 * id, gateway order id), the amount, the hold expiry and the client checkout timeout, documenting 409 HOLD_EXPIRED,
 * COLLECTING_ENTITY_CHANGED and INVALID_STATE; the booking reads take `fields` and `include`. Additive only; synthetic examples.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id);
type Op = {
  responses?: Record<string, { description?: string }>;
  parameters?: { name: string; in: string; required?: boolean }[];
  requestBody?: unknown;
};
const op = (id: string): Op => {
  const r = route(id)!;
  return (doc.paths?.[`${API_BASE_PATH}${r.path}`] as Record<string, Op>)[r.method]!;
};
const AMENITY = '0196f3c0-5555-7aaa-8bbb-000000000003';

describe('BKG-04 the creation body names the payment option', () => {
  const base = { amenityId: AMENITY, startsAt: ['2026-12-07T03:30:00Z'], acceptedTermsHash: 'a'.repeat(64) };

  it('BKG-04 / OQ-40: paymentOption is one of online, offline, account_credit, add_to_invoice, or null, or absent', () => {
    for (const paymentOption of ['online', 'offline', 'account_credit', 'add_to_invoice', null]) {
      expect(B.CreateBookingBody.parse({ ...base, paymentOption }).paymentOption).toBe(paymentOption);
    }
    expect('paymentOption' in B.CreateBookingBody.parse(base)).toBe(false);
    expect(B.CreateBookingBody.safeParse({ ...base, paymentOption: 'cheque' }).success).toBe(false);
  });

  it('BKG-04: creation documents the paid hold, the payment option and the interim refusal of the options not built', () => {
    const create = route('createBooking')!;
    expect(create.description).toContain('paymentOption');
    expect(create.description).toContain('held');
    expect(create.codes?.[422]).toEqual(expect.arrayContaining(['PAID_BOOKING_NOT_AVAILABLE']));
    expect(create.examples?.response).toMatchObject({ status: 'held', paymentOption: 'online' });
    expect(create.examples?.request).toMatchObject({ paymentOption: 'online' });
  });
});

describe('BKG-04 / OQ-229 the booking answers its hold and charge snapshot', () => {
  it('OQ-229 / OQ-235: a held paid booking parses with holdExpiresAt, paymentOption, roundOff, total and the charge with pricedOn', () => {
    const example = route('createBooking')!.examples!.response as Record<string, unknown>;
    const parsed = B.BookingSchema.parse(example);
    expect(parsed).toMatchObject({
      status: 'held',
      paymentOption: 'online',
      holdExpiresAt: expect.any(String),
      roundOff: expect.any(String),
      total: expect.any(String),
      charge: {
        chargeHeadId: expect.any(String),
        taxRateBp: expect.any(Number),
        collectingEntityId: expect.any(String),
        roundOffEnabled: expect.any(Boolean),
        pricedOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      },
    });
    expect(B.BookingSchema.parse({ ...example, roundOff: '-40' }).roundOff).toBe('-40');
    expect(B.BookingSchema.safeParse({ ...example, total: '-1' }).success).toBe(false);
    expect(B.BookingSchema.safeParse({ ...example, paymentOption: 'cheque' }).success).toBe(false);
  });

  it('BKG-03: a free booking answers paymentOption, charge and holdExpiresAt null, round-off 0', () => {
    const example = route('getBooking')!.examples!.response as Record<string, unknown>;
    expect(B.BookingSchema.parse(example)).toMatchObject({
      paymentOption: null,
      charge: null,
      holdExpiresAt: null,
      roundOff: '0',
    });
  });

  it.each(['getBooking', 'getMyBooking', 'listMyBookings', 'listBookings'])(
    'API-08: %s takes fields and include',
    (id) => {
      const names = (op(id).parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name);
      expect(names).toEqual(expect.arrayContaining(['fields', 'include']));
    },
  );
});

describe('BKG-04 / PAY-01 / OQ-218 the payment order of a held booking', () => {
  it('PAY-01: POST /properties/{propertyId}/bookings/{bookingId}/payment-order is idempotent and answers 201', () => {
    const r = route('openBookingPaymentOrder');
    expect(r).toBeDefined();
    expect(r).toMatchObject({
      method: 'post',
      path: '/properties/{propertyId}/bookings/{bookingId}/payment-order',
      idempotent: true,
      status: 201,
    });
    expect(r!.requirements).toEqual(expect.arrayContaining(['BKG-04', 'PAY-01']));
    const params = (op('openBookingPaymentOrder').parameters ?? []).map((p) => `${p.in}:${p.name.toLowerCase()}`);
    expect(params).toEqual(expect.arrayContaining(['path:propertyid', 'path:bookingid', 'header:idempotency-key']));
  });

  it('OQ-218 / OQ-235: the documented codes: 409 HOLD_EXPIRED, COLLECTING_ENTITY_CHANGED, INVALID_STATE; 404; 403; 422; 429; 503', () => {
    const r = route('openBookingPaymentOrder')!;
    expect(r.codes?.[409]).toEqual(
      expect.arrayContaining(['HOLD_EXPIRED', 'COLLECTING_ENTITY_CHANGED', 'INVALID_STATE']),
    );
    expect(r.codes?.[404]).toEqual(['NOT_FOUND']);
    expect(r.codes?.[403]).toEqual(expect.arrayContaining(['FORBIDDEN', 'MODULE_DISABLED']));
    expect(r.codes?.[422]).toEqual(expect.arrayContaining(['GATEWAY_NOT_CONFIGURED', 'NO_COLLECTING_ENTITY']));
    expect(r.codes?.[429]).toEqual(['RATE_LIMITED']);
    expect(r.codes?.[503]).toEqual(['GATEWAY_UNAVAILABLE']);
    for (const s of ['400', '403', '404', '409', '422', '429', '503'])
      expect(op('openBookingPaymentOrder').responses?.[s], s).toBeDefined();
  });

  it('BR-PAY-09 / OQ-218: the answer is the checkout data only, the amount, the hold expiry and the client timeout', () => {
    const example = route('openBookingPaymentOrder')!.examples!.response as Record<string, unknown>;
    const parsed = B.BookingPaymentOrderSchema.parse(example);
    expect(Object.keys(parsed).sort()).toEqual(
      [
        'amount',
        'bookingId',
        'checkout',
        'checkoutTimeoutSeconds',
        'currency',
        'holdExpiresAt',
        'paymentId',
        'state',
      ].sort(),
    );
    expect(Object.keys(parsed.checkout).sort()).toEqual(['keyId', 'orderId', 'provider']);
    // I6 slice 3 fix F3 (OQ-218): 0 is a valid answer (the client must not open checkout); a negative count is not.
    expect(B.BookingPaymentOrderSchema.safeParse({ ...example, checkoutTimeoutSeconds: -1 }).success).toBe(false);
    expect(JSON.stringify(doc.components?.schemas?.BookingPaymentOrder ?? {})).not.toMatch(/secret/i);
  });
});
