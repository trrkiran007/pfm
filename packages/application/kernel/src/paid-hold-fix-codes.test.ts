import { describe, expect, it } from 'vitest';
import { AppErrorCodes, httpStatusFor } from './index';

/**
 * I6 slice 3 fix pass (PAY-09, OQ-246, owner rulings R15 and R17): a convenience fee that changed since the booking quote is a
 * conflict the client resolves by quoting again (409 CONVENIENCE_FEE_CHANGED, as R10); a booking account the consumer cannot
 * view now (a future move-in) is a business-rule refusal (422 BOOKING_ACCOUNT_NOT_VISIBLE). Stable codes (CLAUDE.md section 8).
 */
describe('I6 slice 3 fix codes and their HTTP statuses (CLAUDE.md section 8)', () => {
  it('R17 / PAY-09: CONVENIENCE_FEE_CHANGED is a conflict (409); the client re-quotes', () => {
    expect((AppErrorCodes as Record<string, string>).CONVENIENCE_FEE_CHANGED).toBe('CONVENIENCE_FEE_CHANGED');
    expect(httpStatusFor('CONVENIENCE_FEE_CHANGED')).toBe(409);
  });

  it('R15 / BR-ACC-02: BOOKING_ACCOUNT_NOT_VISIBLE is a business-rule refusal (422)', () => {
    expect((AppErrorCodes as Record<string, string>).BOOKING_ACCOUNT_NOT_VISIBLE).toBe('BOOKING_ACCOUNT_NOT_VISIBLE');
    expect(httpStatusFor('BOOKING_ACCOUNT_NOT_VISIBLE')).toBe(422);
  });
});
