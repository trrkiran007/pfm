import { describe, expect, it } from 'vitest';
import { PaymentSucceededPayloadSchema } from './receivables';

/**
 * I6 slice 4 (OQ-142, OQ-216, OQ-128; ADR-0006 step 4): `receivables.payment.succeeded.v1` gains the optional `captureReview` of a
 * capture posted straight to advance credit and flagged for review (a second capture on one order, or an amount other than the
 * order's): Bookings never confirms a booking with it (unplaced `capture_review`). Additive: every earlier payload parses
 * unchanged. A closed code only (no free text). Synthetic values.
 */
const ID = '0195f3a0-0000-7000-8000-000000000041';
const booking = {
  paymentId: ID,
  accountId: ID,
  collectingEntityId: ID,
  channel: 'online',
  mode: 'online',
  paymentDate: '2026-12-01',
  amountMinor: '677000',
  allocatedMinor: '0',
  advanceMinor: '677000',
  allocations: [],
  receiptId: ID,
  realisation: 'final',
  postedOn: '2026-12-01',
  purpose: 'booking',
  bookingId: ID,
};

describe('OQ-142 / OQ-216 receivables.payment.succeeded.v1 captureReview (additive, optional)', () => {
  it('OQ-216: a booking payment flagged for review names its review code; one without the field parses as before', () => {
    expect(PaymentSucceededPayloadSchema.parse(booking)).toEqual(booking);
    for (const captureReview of ['amount_mismatch', 'second_capture'])
      expect(PaymentSucceededPayloadSchema.parse({ ...booking, captureReview })).toEqual({ ...booking, captureReview });
  });

  it('OQ-142: the review code is a closed code', () => {
    expect(PaymentSucceededPayloadSchema.safeParse({ ...booking, captureReview: 'looks odd' }).success).toBe(false);
    expect(PaymentSucceededPayloadSchema.safeParse({ ...booking, captureReview: null }).success).toBe(false);
  });
});
