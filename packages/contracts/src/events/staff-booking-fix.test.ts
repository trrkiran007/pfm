import { describe, expect, it } from 'vitest';
import { BOOKINGS_EVENT_SCHEMAS, BookingCancelledProducerPayloadSchema } from './bookings';
import { parseEventPayloadLeniently } from './receivables';

/**
 * I6 slice 6 fix pass contract (BKG-06, OQ-283 / R28, OQ-212): a hold Receivables refused after it was placed is cancelled by the
 * system at once, so `bookings.booking.cancelled.v1` gains the closed system code `settlement_refused` (additive; the released
 * `payment_reversed` stays) with `previousStatus` held, so Receivables closes the booking. Refund 0, no initiator. Ids and codes
 * only; synthetic values.
 */
const CORE = {
  bookingId: '0195f3a0-0000-7000-8000-000000000001',
  amenityId: '0195f3a0-0000-7000-8000-000000000002',
  memberId: '0195f3a0-0000-7000-8000-000000000003',
  unitId: null,
  startsAt: '2026-12-05T12:30:00.000Z',
  endsAt: '2026-12-05T16:30:00.000Z',
  headCount: 1,
  status: 'cancelled',
  createdByKind: 'staff',
};
const REFUSED = {
  ...CORE,
  cancelInitiator: null,
  refundMinor: '0',
  systemReason: 'settlement_refused',
  previousStatus: 'held',
};

describe('OQ-283 / R28 cancelled.v1 names a hold released after a Receivables refusal', () => {
  it('OQ-283: the producer accepts systemReason settlement_refused with no initiator and previousStatus held', () => {
    expect(BookingCancelledProducerPayloadSchema.safeParse(REFUSED).success).toBe(true);
  });

  it('OQ-283: settlement_refused still needs no initiator (an initiator with a system code is refused)', () => {
    expect(BookingCancelledProducerPayloadSchema.safeParse({ ...REFUSED, cancelInitiator: 'staff' }).success).toBe(
      false,
    );
  });

  it('OQ-217: the released payment_reversed code still parses; free text never does', () => {
    expect(
      BookingCancelledProducerPayloadSchema.safeParse({ ...REFUSED, systemReason: 'payment_reversed' }).success,
    ).toBe(true);
    expect(
      BookingCancelledProducerPayloadSchema.safeParse({ ...REFUSED, systemReason: 'refused by billing' }).success,
    ).toBe(false);
  });

  it('OQ-128: the consumer parses it leniently with the code kept', () => {
    const parsed = parseEventPayloadLeniently(BOOKINGS_EVENT_SCHEMAS['bookings.booking.cancelled.v1']!, REFUSED);
    expect(parsed.success && (parsed.data as Record<string, unknown>).systemReason).toBe('settlement_refused');
  });
});
