import { describe, expect, it } from 'vitest';
import { depositReleaseMode, paymentDecisionOf } from './booking-read';

/**
 * I6 slice 10 fix (R37 / OQ-308, R38 / OQ-309): what a booking read says, from what Bookings already records. The payment
 * decision of a paid booking comes from its own saga rows (one `booking_payment` row per arrival of money, migration 0094): none
 * yet is `pending`, any arrival that confirmed or went to approval is `placed`, and rows that are all unplaced are `unplaced`
 * (the money stays as account credit, BR-BKG-03). A free booking has none. The deposit release mode follows `bkg.deposit_release`.
 */
describe('R37 / OQ-308 / BR-BKG-03 the payment decision of a booking read', () => {
  it('R37: a free booking has no payment decision', () => {
    expect(paymentDecisionOf(null, [])).toBeNull();
    expect(paymentDecisionOf(undefined, ['unplaced'])).toBeNull();
  });

  it('R37: a paid booking with no arrival of money yet is pending', () => {
    for (const option of ['online', 'account_credit', 'offline', 'add_to_invoice'] as const)
      expect(paymentDecisionOf(option, [])).toBe('pending');
  });

  it('R37: an arrival that confirmed or went to approval is placed, even beside an unplaced one', () => {
    expect(paymentDecisionOf('online', ['confirmed'])).toBe('placed');
    expect(paymentDecisionOf('online', ['pending_approval'])).toBe('placed');
    expect(paymentDecisionOf('online', ['unplaced', 'confirmed'])).toBe('placed');
    expect(paymentDecisionOf('account_credit', ['pending_approval', 'unplaced'])).toBe('placed');
  });

  it('BR-BKG-03 / R37: arrivals that are all unplaced are unplaced (kept as account credit)', () => {
    expect(paymentDecisionOf('online', ['unplaced'])).toBe('unplaced');
    expect(paymentDecisionOf('online', ['unplaced', 'unplaced'])).toBe('unplaced');
  });
});

describe('R38 / OQ-309 / BKG-12 the deposit release mode of the staff read', () => {
  it('R38: with bkg.deposit_release on staff decide (manual); off, the system releases in full after the end (automatic)', () => {
    expect(depositReleaseMode(true)).toBe('manual');
    expect(depositReleaseMode(false)).toBe('automatic');
  });
});
