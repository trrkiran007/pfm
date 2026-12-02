import { describe, expect, it } from 'vitest';
import { API_BASE_PATH } from '../common';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS } from './routes';

/**
 * I6 slice 5 contract (OQ-56, OQ-54, BR-BKG-05, OQ-209, BKG-08, API-08): `GET .../bookings/{bookingId}/cancellation-preview` answers
 * what cancelling the booking now would refund (who would cancel, the basis and percent, the fee, tax and deposit parts and their
 * total, as of the server clock), for the booker or the staff who may cancel; staff may ask for a property-initiated
 * cancellation (`propertyInitiated=true`). `POST .../cancel` takes the optional `propertyInitiated` (staff only, reason
 * required). Booking reads gain `refundSplit` (null until a paid booking's refund is recorded). Additive only; synthetic examples.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id);
type Op = { responses?: Record<string, unknown>; parameters?: { name: string; in: string }[] };
const op = (id: string): Op => {
  const r = route(id)!;
  return (doc.paths?.[`${API_BASE_PATH}${r.path}`] as Record<string, Op>)[r.method]!;
};

describe('OQ-56 GET /properties/{propertyId}/bookings/{bookingId}/cancellation-preview', () => {
  it('OQ-56: the route is documented, read-only (no Idempotency-Key), 200 with the preview', () => {
    const r = route('getBookingCancellationPreview');
    expect(r).toBeDefined();
    expect(r!.method).toBe('get');
    expect(r!.path).toBe('/properties/{propertyId}/bookings/{bookingId}/cancellation-preview');
    expect(r!.status).toBe(200);
    expect(r!.idempotent ?? false).toBe(false);
    expect(Object.keys(op('getBookingCancellationPreview').responses ?? {})).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '404', '409']),
    );
    expect(op('getBookingCancellationPreview').parameters?.map((p) => p.name)).toEqual(
      expect.arrayContaining(['propertyId', 'bookingId', 'propertyInitiated', 'fields', 'include']),
    );
  });

  it('OQ-56 / BR-ACC-01: the refusals are documented with their stable codes', () => {
    const codes = route('getBookingCancellationPreview')!.codes!;
    expect(codes[403]).toEqual(expect.arrayContaining(['FORBIDDEN', 'MODULE_DISABLED']));
    expect(codes[404]).toEqual(['NOT_FOUND']);
    expect(codes[409]).toEqual(['INVALID_STATE']);
    expect(codes[400]).toEqual(['VALIDATION_FAILED']);
  });

  it('OQ-56: the query takes propertyInitiated as true or false (default false) and the API-08 read parameters', () => {
    expect(B.CancellationPreviewQuery.parse({})).toEqual({ propertyInitiated: false });
    expect(B.CancellationPreviewQuery.parse({ propertyInitiated: 'true' })).toEqual({ propertyInitiated: true });
    expect(B.CancellationPreviewQuery.parse({ propertyInitiated: 'false', fields: 'totalMinor' })).toMatchObject({
      propertyInitiated: false,
      fields: 'totalMinor',
    });
    expect(B.CancellationPreviewQuery.safeParse({ propertyInitiated: 'yes' }).success).toBe(false);
  });

  it('BR-BKG-05 / OQ-209: the preview states each part in paise and their total; the example is a 50% tier on a paid booking', () => {
    const example = route('getBookingCancellationPreview')!.examples!.response as Record<string, unknown>;
    const parsed = B.CancellationPreviewSchema.parse(example);
    expect(parsed).toMatchObject({ initiator: 'consumer', basis: 'tier', percent: 50, currency: 'INR' });
    expect(BigInt(parsed.fee) + BigInt(parsed.tax) + BigInt(parsed.deposit)).toBe(BigInt(parsed.total));
    expect(B.CancellationPreviewSchema.safeParse({ ...example, basis: 'other' }).success).toBe(false);
    expect(B.CancellationPreviewSchema.safeParse({ ...example, fee: '-1' }).success).toBe(false);
  });
});

describe('OQ-54 / BKG-08 cancel takes propertyInitiated; booking reads gain refundSplit', () => {
  it('OQ-54: propertyInitiated is an optional boolean on the cancel body', () => {
    expect(B.CancelBody.parse({ version: 2, reason: 'Hall flooded', propertyInitiated: true })).toMatchObject({
      propertyInitiated: true,
    });
    expect(B.CancelBody.parse({ version: 2 }).propertyInitiated).toBeUndefined();
    expect(B.CancelBody.safeParse({ version: 2, propertyInitiated: 'yes' }).success).toBe(false);
    expect(route('cancelBooking')!.description).toContain('propertyInitiated');
    expect(route('cancelBooking')!.description).toContain('refund-due');
  });

  it('BR-BKG-05: a booking carries refundSplit, null or the fee, tax and deposit parts in paise; the cancel example shows a paid split', () => {
    const cancelled = route('cancelBooking')!.examples!.response as Record<string, unknown>;
    const parsed = B.BookingSchema.parse(cancelled);
    expect(parsed.refundSplit).toEqual({ fee: '50000', tax: '9000', deposit: '100000', roundOff: '0' });
    expect(parsed.refund).toBe('159000');
    const free = route('getBooking')!.examples!.response as Record<string, unknown>;
    expect(B.BookingSchema.parse(free).refundSplit).toBeNull();
    expect(B.BookingSchema.safeParse({ ...free, refundSplit: { fee: '1', tax: '0' } }).success).toBe(false);
  });
});
