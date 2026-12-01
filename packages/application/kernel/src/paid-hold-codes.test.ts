import { describe, expect, it } from 'vitest';
import { AppErrorCodes, httpStatusFor } from './index';

/**
 * I6 slice 3 (BKG-04, OQ-218, OQ-235, owner ruling R10): the payment order of a hold that lapsed is a conflict the client
 * resolves by quoting again (409 HOLD_EXPIRED), and so is a collecting entity in force that is no longer the one the consumer
 * accepted in the quote (409 COLLECTING_ENTITY_CHANGED). Both are stable codes (CLAUDE.md section 8).
 */
describe('I6 slice 3 paid hold codes and their HTTP statuses (CLAUDE.md section 8)', () => {
  it('BKG-04 / OQ-218: HOLD_EXPIRED is a conflict (409)', () => {
    expect((AppErrorCodes as Record<string, string>).HOLD_EXPIRED).toBe('HOLD_EXPIRED');
    expect(httpStatusFor('HOLD_EXPIRED')).toBe(409);
  });

  it('OQ-235 / R10: COLLECTING_ENTITY_CHANGED is a conflict (409); the client re-quotes', () => {
    expect((AppErrorCodes as Record<string, string>).COLLECTING_ENTITY_CHANGED).toBe('COLLECTING_ENTITY_CHANGED');
    expect(httpStatusFor('COLLECTING_ENTITY_CHANGED')).toBe(409);
  });
});
