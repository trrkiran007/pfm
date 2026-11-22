import { describe, expect, it } from 'vitest';
import { errorCodeOf, errorMessageKey } from './errors';

/** Stable API error codes map to translated messages (CLAUDE.md section 8). */
describe('CLAUDE.md section 8 error code mapping', () => {
  it('BR-BKG-01: a taken slot maps to its own message', () => {
    expect(errorMessageKey('BOOKING_SLOT_TAKEN')).toBe('errors.BOOKING_SLOT_TAKEN');
  });

  it('BKG-02: changed terms map to the terms-changed message and missing terms to the accept message', () => {
    expect(errorMessageKey('TERMS_CHANGED')).toBe('errors.TERMS_CHANGED');
    expect(errorMessageKey('TERMS_NOT_ACCEPTED')).toBe('errors.TERMS_NOT_ACCEPTED');
  });

  it('BR-BKG-04: capacity and limit codes have their own messages', () => {
    expect(errorMessageKey('CAPACITY_EXCEEDED')).toBe('errors.CAPACITY_EXCEEDED');
    expect(errorMessageKey('BOOKING_LIMIT_REACHED')).toBe('errors.BOOKING_LIMIT_REACHED');
  });

  it('unknown or missing codes fall back to the generic message', () => {
    expect(errorMessageKey('SOMETHING_NEW')).toBe('common.error');
    expect(errorMessageKey(undefined)).toBe('common.error');
  });

  it('reads the code from the error envelope and ignores anything else', () => {
    expect(errorCodeOf({ error: { code: 'VERSION_CONFLICT', message: 'x' } })).toBe('VERSION_CONFLICT');
    expect(errorCodeOf({ error: {} })).toBeUndefined();
    expect(errorCodeOf('network down')).toBeUndefined();
    expect(errorCodeOf(undefined)).toBeUndefined();
  });
});
