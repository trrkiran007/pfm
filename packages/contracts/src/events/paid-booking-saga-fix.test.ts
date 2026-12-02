import { describe, expect, it } from 'vitest';
import {
  BOOKING_PAYMENT_REVERSED_V1,
  BOOKINGS_EVENT_SCHEMAS,
  BookingCancelledPayloadSchema,
  BookingCancelledProducerPayloadSchema,
  BookingPaymentReversedPayloadSchema,
} from './bookings';
import {
  PAID_BOOKING_NEW_EVENT_TYPES,
  PAID_BOOKING_PRODUCER_SCHEMAS,
  assertProducerEventPayload,
} from './paid-booking';
import { InvoicePostedPayloadSchema, RECEIVABLES_EVENT_SCHEMAS } from './receivables';

/**
 * I6 slice 4 fix pass (ADR-0006, OQ-128; additive contracts, producers strict, consumers lenient). F2 (OQ-212, architect M2):
 * `bookings.booking.cancelled.v1` gains an optional `previousStatus`, so Receivables releases a reservation only for a cancellation
 * before confirmation. F11 (owner ruling R19, OQ-260): `receivables.invoice.posted.v1` gains an optional `bookingId`; the source
 * enum stays frozen. F12 (owner ruling R20, OQ-261): the new `bookings.booking.payment-reversed.v1` (ids and the instant only).
 * Every earlier payload parses unchanged. Synthetic values.
 */
const ID = '0195f3a0-0000-7000-8000-000000000051';
const ID2 = '0195f3a0-0000-7000-8000-000000000052';
const cancelled = {
  bookingId: ID,
  amenityId: ID,
  memberId: ID,
  unitId: null,
  startsAt: '2026-12-14T04:30:00.000Z',
  endsAt: '2026-12-14T05:30:00.000Z',
  headCount: 1,
  status: 'cancelled',
  createdByKind: 'consumer',
  cancelInitiator: 'consumer',
  refundMinor: '0',
};

describe('OQ-212 / F2 bookings.booking.cancelled.v1 previousStatus (additive, optional)', () => {
  it('OQ-212: a cancellation names the status it left; one without it parses as before (consumer and producer)', () => {
    expect(BookingCancelledPayloadSchema.parse(cancelled)).toEqual(cancelled);
    expect(BookingCancelledProducerPayloadSchema.safeParse(cancelled).success).toBe(true);
    for (const previousStatus of ['held', 'pending_approval', 'confirmed', 'checked_in']) {
      expect(BookingCancelledPayloadSchema.parse({ ...cancelled, previousStatus })).toEqual({
        ...cancelled,
        previousStatus,
      });
      expect(BookingCancelledProducerPayloadSchema.safeParse({ ...cancelled, previousStatus }).success).toBe(true);
    }
    expect(
      BOOKINGS_EVENT_SCHEMAS['bookings.booking.cancelled.v1']!.parse({ ...cancelled, previousStatus: 'held' }),
    ).toEqual({
      ...cancelled,
      previousStatus: 'held',
    });
  });

  it('OQ-212: previousStatus is a closed booking status, never cancelled itself', () => {
    for (const previousStatus of ['cancelled', 'paid', '', null])
      expect(BookingCancelledProducerPayloadSchema.safeParse({ ...cancelled, previousStatus }).success).toBe(false);
  });
});

const posted = {
  invoiceId: ID,
  accountId: ID,
  collectingEntityId: ID,
  issueDate: '2026-12-01',
  dueDate: '2026-12-01',
  subtotalMinor: '650000',
  taxMinor: '27000',
  roundOffMinor: '0',
  totalMinor: '677000',
  state: 'posted',
  source: 'ad_hoc',
};

describe('R19 / OQ-260 / F11 receivables.invoice.posted.v1 bookingId (additive, optional; source enum frozen)', () => {
  it('OQ-260: a booking invoice names its booking; an invoice without it parses as before', () => {
    expect(InvoicePostedPayloadSchema.parse(posted)).toEqual(posted);
    expect(InvoicePostedPayloadSchema.parse({ ...posted, bookingId: ID2 })).toEqual({ ...posted, bookingId: ID2 });
    expect(RECEIVABLES_EVENT_SCHEMAS['receivables.invoice.posted.v1']!.parse({ ...posted, bookingId: ID2 })).toEqual({
      ...posted,
      bookingId: ID2,
    });
  });

  it('R19: the booking id is a UUID, and the source enum still has no booking value', () => {
    expect(InvoicePostedPayloadSchema.safeParse({ ...posted, bookingId: 'B-001' }).success).toBe(false);
    expect(InvoicePostedPayloadSchema.safeParse({ ...posted, source: 'booking' }).success).toBe(false);
  });
});

const reversed = { bookingId: ID, paymentId: ID2, amenityId: ID, occurredAt: '2026-12-02T06:00:00.000Z' };

describe('R20 / OQ-261 / F12 bookings.booking.payment-reversed.v1 (new, ids only)', () => {
  it('OQ-261: the type is registered for consumers (lenient) and producers (strict), and checked on every append', () => {
    expect(BOOKING_PAYMENT_REVERSED_V1).toBe('bookings.booking.payment-reversed.v1');
    expect(BOOKINGS_EVENT_SCHEMAS[BOOKING_PAYMENT_REVERSED_V1]!.parse({ ...reversed, later: 1 })).toEqual(reversed);
    expect(PAID_BOOKING_PRODUCER_SCHEMAS[BOOKING_PAYMENT_REVERSED_V1]).toBe(BookingPaymentReversedPayloadSchema);
    expect(PAID_BOOKING_NEW_EVENT_TYPES).toContain(BOOKING_PAYMENT_REVERSED_V1);
    expect(() => assertProducerEventPayload(BOOKING_PAYMENT_REVERSED_V1, reversed)).not.toThrow();
  });

  it('OQ-261: producers strict: every fact required, ids are UUIDs, the instant is ISO, nothing else travels', () => {
    for (const k of Object.keys(reversed)) {
      const partial: Record<string, unknown> = { ...reversed };
      delete partial[k];
      expect(BookingPaymentReversedPayloadSchema.safeParse(partial).success, k).toBe(false);
    }
    expect(BookingPaymentReversedPayloadSchema.safeParse({ ...reversed, paymentId: 'pay_X' }).success).toBe(false);
    expect(BookingPaymentReversedPayloadSchema.safeParse({ ...reversed, occurredAt: '2026-12-02' }).success).toBe(
      false,
    );
    expect(BookingPaymentReversedPayloadSchema.safeParse({ ...reversed, memberName: 'x' }).success).toBe(false);
  });
});
