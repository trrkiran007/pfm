import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { InvoiceView } from './receivables-invoices';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 4 fix pass contracts. F13 (owner ruling R14, OQ-253, ADR-0007): `POST .../bookings/{bookingId}/payment-option`
 * (Idempotency-Key, 200 with the booking) switches a held booking between online and account_credit; strict body with the
 * option and the version; 409 HOLD_EXPIRED, INVALID_STATE (payment_started) and VERSION_CONFLICT, 403, 404 documented. F11 (owner
 * ruling R19, OQ-260): the staff invoice view takes an optional bookingId; its source enum stays frozen. F14 (OQ-249): the order
 * documents 409 CONVENIENCE_FEE_CHANGED for a fee missing from the body. Additive only; synthetic examples.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id);
type Op = { responses?: Record<string, unknown>; requestBody?: unknown };
const op = (id: string): Op => {
  const r = route(id)!;
  return (doc.paths?.[`${API_BASE_PATH}${r.path}`] as Record<string, Op>)[r.method]!;
};

describe('R14 / OQ-253 / F13 POST /properties/{propertyId}/bookings/{bookingId}/payment-option', () => {
  it('R14 / ADR-0007: the route is documented, idempotent, answers 200 with the booking', () => {
    const r = route('switchBookingPaymentOption');
    expect(r).toBeDefined();
    expect(r!.method).toBe('post');
    expect(r!.path).toBe('/properties/{propertyId}/bookings/{bookingId}/payment-option');
    expect(r!.status).toBe(200);
    expect(r!.idempotent).toBe(true);
    expect(Object.keys(op('switchBookingPaymentOption').responses ?? {})).toEqual(
      expect.arrayContaining(['200', '400', '403', '404', '409']),
    );
    const codes = r!.codes!;
    expect(codes[409]).toEqual(expect.arrayContaining(['HOLD_EXPIRED', 'INVALID_STATE', 'VERSION_CONFLICT']));
    expect(codes[403]).toEqual(expect.arrayContaining(['FORBIDDEN', 'MODULE_DISABLED']));
    expect(codes[404]).toEqual(['NOT_FOUND']);
    expect(r!.description).toContain('payment_started');
  });

  it('R14: the body names online or account_credit and the version read; nothing else', () => {
    expect(B.SwitchBookingPaymentOptionBody.parse({ paymentOption: 'account_credit', version: 1 })).toEqual({
      paymentOption: 'account_credit',
      version: 1,
    });
    for (const bad of [
      { paymentOption: 'offline', version: 1 },
      { paymentOption: 'online' },
      { paymentOption: 'online', version: 1, amount: '1' },
    ])
      expect(B.SwitchBookingPaymentOptionBody.safeParse(bad).success).toBe(false);
    const example = route('switchBookingPaymentOption')!.examples!.response as Record<string, unknown>;
    expect(B.BookingSchema.parse(example)).toMatchObject({ status: 'held', paymentOption: 'account_credit' });
  });
});

describe('R19 / OQ-260 / F11 the invoice view names the booking of a booking invoice', () => {
  it('OQ-260: bookingId is optional and a UUID; the source enum has no booking value', () => {
    const shape = InvoiceView.shape;
    expect(shape.bookingId).toBeDefined();
    expect(shape.bookingId!.safeParse(undefined).success).toBe(true);
    expect(shape.bookingId!.safeParse('0195f3a0-0000-7000-8000-000000000081').success).toBe(true);
    expect(shape.bookingId!.safeParse('B-1').success).toBe(false);
    expect(shape.source.safeParse('booking').success).toBe(false);
  });
});

describe('OQ-249 / F14 the booking order documents a fee missing from its body', () => {
  it('OQ-249: openBookingPaymentOrder documents 409 CONVENIENCE_FEE_CHANGED and the fee_missing reason', () => {
    const r = route('openBookingPaymentOrder')!;
    expect(r.codes![409]).toEqual(expect.arrayContaining(['CONVENIENCE_FEE_CHANGED']));
    expect(r.description).toContain('fee_missing');
  });
});
