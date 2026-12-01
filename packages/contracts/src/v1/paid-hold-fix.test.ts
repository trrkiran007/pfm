import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 3 fix pass, contract (BKG-04, BKG-08, PAY-01, PAY-09, OQ-218, OQ-246; owner rulings R15, R16, R17). Additive only:
 * F3 checkoutTimeoutSeconds may be 0 (the client must not open checkout then and times out from holdExpiresAt); F6 the
 * payment-order body names the online method and the fee the quote showed (both optional), the order answers the fee, the
 * order amount and the checkout restriction only when the payer bears a fee, and a consumer quote may carry convenienceFees;
 * 409 CONVENIENCE_FEE_CHANGED and 422 BOOKING_ACCOUNT_NOT_VISIBLE are documented on the order; F2 a held booking cancelled
 * refunds 0; F5 a paid total of 0 is 422 BOOKING_CHARGE_NOT_POSTABLE (amount_not_postable). Synthetic examples.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id);
type Op = { requestBody?: { content?: Record<string, { schema?: unknown }> } };
const op = (id: string): Op => {
  const r = route(id)!;
  return (doc.paths?.[`${API_BASE_PATH}${r.path}`] as Record<string, Op>)[r.method]!;
};
const order = () => route('openBookingPaymentOrder')!.examples!.response as Record<string, unknown>;

describe('F3 / OQ-218 the client timeout may be 0', () => {
  it('OQ-218: checkoutTimeoutSeconds is 0 or more (never negative) and the route says not to open checkout at 0', () => {
    expect(B.BookingPaymentOrderSchema.safeParse({ ...order(), checkoutTimeoutSeconds: 0 }).success).toBe(true);
    expect(B.BookingPaymentOrderSchema.safeParse({ ...order(), checkoutTimeoutSeconds: -1 }).success).toBe(false);
    const description = route('openBookingPaymentOrder')!.description!;
    expect(description).toMatch(/must not open (hosted )?checkout/);
    expect(description).toContain('holdExpiresAt');
  });
});

describe('F6 / R17 / PAY-09 the convenience fee on the booking quote and order', () => {
  it('PAY-09: the order body names the online method and the fee the quote showed; both optional, nothing else', () => {
    const body = route('openBookingPaymentOrder')!.body!;
    expect(body.safeParse({}).success).toBe(true);
    expect(body.safeParse({ method: 'card', convenienceFee: '13540' }).success).toBe(true);
    expect(body.safeParse({ method: 'cash' }).success).toBe(false);
    expect(body.safeParse({ convenienceFee: '-1' }).success).toBe(false);
    expect(body.safeParse({ convenienceFee: 13540 }).success).toBe(false);
    expect(body.safeParse({ note: 'x' }).success).toBe(false);
    expect(op('openBookingPaymentOrder').requestBody?.content?.['application/json']?.schema).toBeDefined();
  });

  it('OQ-08 / C1: the order answers the fee, the order amount and the checkout restriction when the payer bears one (optional fields)', () => {
    const withFee = {
      ...order(),
      convenienceFee: { method: 'card', amount: '13540' },
      orderAmount: '231500',
      checkoutRestriction: { method: 'card' },
    };
    expect(B.BookingPaymentOrderSchema.parse(withFee)).toMatchObject({
      convenienceFee: { method: 'card', amount: '13540' },
      orderAmount: '231500',
      checkoutRestriction: { method: 'card' },
    });
    expect(B.BookingPaymentOrderSchema.safeParse(order()).success).toBe(true);
  });

  it('PAY-09 / R17: a consumer quote may carry convenienceFees (per method: bearer, fee, amount payable; methodRequired)', () => {
    const quote = route('quoteBooking')!.examples!.response as Record<string, unknown>;
    const fees = {
      methodRequired: true,
      methods: [
        { method: 'upi', bearer: 'property', convenienceFee: '0', amountPayable: '217960' },
        { method: 'card', bearer: 'payer', convenienceFee: '4359', amountPayable: '222319' },
      ],
    };
    expect(B.QuoteResponse.parse({ ...quote, convenienceFees: fees }).convenienceFees).toEqual(fees);
    expect('convenienceFees' in B.QuoteResponse.parse(quote)).toBe(false);
    expect(route('quoteBooking')!.description).toContain('convenienceFees');
  });

  it('R17 / R15: the order documents 409 CONVENIENCE_FEE_CHANGED and 422 BOOKING_ACCOUNT_NOT_VISIBLE', () => {
    const codes = route('openBookingPaymentOrder')!.codes!;
    expect(codes[409]).toEqual(expect.arrayContaining(['CONVENIENCE_FEE_CHANGED', 'INVALID_STATE']));
    expect(codes[422]).toEqual(expect.arrayContaining(['BOOKING_ACCOUNT_NOT_VISIBLE']));
    const description = route('openBookingPaymentOrder')!.description!;
    expect(description).toContain('CONVENIENCE_FEE_CHANGED');
    expect(description).toContain('BOOKING_ACCOUNT_NOT_VISIBLE');
  });
});

describe('F2 / F5 documented outcomes', () => {
  it('BKG-08 / OQ-216: cancelling a held booking refunds 0 (no money was received)', () => {
    expect(route('cancelBooking')!.description).toMatch(/held booking[^.]*refund[^.]*0/i);
  });

  it('R16: a paid total of 0 after round-off is 422 BOOKING_CHARGE_NOT_POSTABLE (amount_not_postable) on the quote and on creation', () => {
    for (const id of ['quoteBooking', 'createBooking']) {
      expect(route(id)!.description, id).toMatch(/total of 0[^.]*amount_not_postable/);
    }
  });
});
