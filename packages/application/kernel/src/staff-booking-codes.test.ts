import { describe, expect, it } from 'vitest';
import { AppErrorCodes, httpStatusFor } from './index';

/**
 * I6 slice 6 (BKG-06, OQ-214): an offline booking payment that the I5 rules would send for approval (front-desk cash above the
 * property limit, a date back beyond the configured days) cannot hold a slot while it waits: a business-rule refusal, 422
 * BOOKING_PAYMENT_NEEDS_APPROVAL (staff add the fee to the next invoice instead). A stable code (CLAUDE.md section 8).
 */
describe('I6 slice 6 staff booking codes and their HTTP statuses (CLAUDE.md section 8)', () => {
  it('BKG-06 / OQ-214: BOOKING_PAYMENT_NEEDS_APPROVAL is a business-rule refusal (422)', () => {
    expect((AppErrorCodes as Record<string, string>).BOOKING_PAYMENT_NEEDS_APPROVAL).toBe(
      'BOOKING_PAYMENT_NEEDS_APPROVAL',
    );
    expect(httpStatusFor('BOOKING_PAYMENT_NEEDS_APPROVAL')).toBe(422);
  });
});
