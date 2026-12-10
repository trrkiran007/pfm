import { describe, expect, it } from 'vitest';
import { AppErrorCodes, httpStatusFor } from './index';

/**
 * I6 slice 2 fix (BKG-02, OQ-208): a Receivables price that does not match the quote is an internal invariant broken (F6,
 * architect m1): 500 with its stable code, never a client 409. A selection whose amounts a quote cannot state is a business
 * rule (F9): 422.
 */
describe('I6 slice 2 fix booking charge codes and their HTTP statuses (CLAUDE.md section 8)', () => {
  it('F6 / OQ-208: BOOKING_CHARGE_INVARIANT is an internal error (500), not a conflict', () => {
    expect((AppErrorCodes as Record<string, string>).BOOKING_CHARGE_INVARIANT).toBe('BOOKING_CHARGE_INVARIANT');
    expect(httpStatusFor('BOOKING_CHARGE_INVARIANT')).toBe(500);
  });

  it('F9: BOOKING_AMOUNT_TOO_LARGE is a business rule violation (422)', () => {
    expect(httpStatusFor('BOOKING_AMOUNT_TOO_LARGE')).toBe(422);
  });
});
