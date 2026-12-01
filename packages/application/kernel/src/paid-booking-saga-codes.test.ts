import { describe, expect, it } from 'vitest';
import { AppErrorCodes, httpStatusFor } from './errors';

/**
 * I6 slice 4 (OQ-213, BKG-04): pay from credit is refused when the account's usable credit does not cover the booking total (no
 * mixed credit plus gateway payment in MVP): a business-rule refusal with a stable code (CLAUDE.md section 8).
 */
describe('I6 slice 4 codes and their HTTP statuses (CLAUDE.md section 8)', () => {
  it('OQ-213: INSUFFICIENT_CREDIT is a business-rule refusal (422)', () => {
    expect((AppErrorCodes as Record<string, string>).INSUFFICIENT_CREDIT).toBe('INSUFFICIENT_CREDIT');
    expect(httpStatusFor('INSUFFICIENT_CREDIT')).toBe(422);
  });
});
