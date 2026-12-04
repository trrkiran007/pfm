import { describe, expect, it } from 'vitest';
import type { BookingDto } from './dto';
import { withDepositMode, withPaymentDecision } from './read-decision';

/**
 * I6 slice 10 fix (R37 / OQ-308, R38 / OQ-309): the single booking reads answer, additively, `paymentDecision` for a paid
 * booking (from the booking's own `booking_payment` rows; Bookings never reads Receivables tables) and, on the staff read of a
 * booking with a deposit, `deposit.mode` from `bkg.deposit_release`. A free booking and a booking without a deposit answer as
 * before (nothing added). Synthetic values.
 */
const base = {
  id: '0195f3a0-0000-7000-8000-000000000a01',
  paymentOption: 'online',
  depositMinor: '500000',
  deposit: {
    state: 'held',
    heldMinor: '500000',
    releasedMinor: null,
    deductedMinor: null,
    decidedBy: null,
    decidedAt: null,
    reason: null,
  },
} as unknown as BookingDto;
const free = { ...base, paymentOption: null, depositMinor: '0', deposit: undefined } as unknown as BookingDto;

describe('R37 / OQ-308 the payment decision on a booking read', () => {
  it('R37: a paid booking with no booking_payment row is pending; a placed row is placed; only unplaced rows are unplaced', () => {
    expect(withPaymentDecision(base, []).paymentDecision).toBe('pending');
    expect(withPaymentDecision(base, [{ outcome: 'confirmed' }]).paymentDecision).toBe('placed');
    expect(withPaymentDecision(base, [{ outcome: 'pending_approval' }]).paymentDecision).toBe('placed');
    expect(withPaymentDecision(base, [{ outcome: 'unplaced' }]).paymentDecision).toBe('unplaced');
  });

  it('R37: a free booking answers as before (no paymentDecision key)', () => {
    expect('paymentDecision' in withPaymentDecision(free, [])).toBe(false);
    expect(withPaymentDecision(free, [])).toEqual(free);
  });
});

describe('R38 / OQ-309 the deposit release mode on the staff booking read', () => {
  it('R38: flag on is manual, flag off is automatic; the rest of the deposit view is unchanged', () => {
    expect(withDepositMode(base, true).deposit).toEqual({ ...base.deposit, mode: 'manual' });
    expect(withDepositMode(base, false).deposit).toEqual({ ...base.deposit, mode: 'automatic' });
  });

  it('R38: a booking without a deposit answers as before', () => {
    expect(withDepositMode(free, true)).toEqual(free);
    const nullDeposit = { ...base, deposit: null } as unknown as BookingDto;
    expect(withDepositMode(nullDeposit, false)).toEqual(nullDeposit);
  });
});
