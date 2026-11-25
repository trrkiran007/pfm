import { describe, expect, it } from 'vitest';
import messages from '../../messages/en.json';
import { errorMessageKey } from '../errors';

const keys = messages as Record<string, string>;

/** The billing error codes the screens translate (CLAUDE.md section 8, I4 Slice 1 to 7 stable codes). */
const BILLING_CODES = [
  'NUMBER_SERIES_IN_USE',
  'ENTITY_CHANGE_BLOCKED',
  'ENTITY_CHANGE_PENDING',
  'PREVIEW_STALE',
  'RUN_EXISTS',
  'NO_COLLECTING_ENTITY',
  'INVOICE_HAS_ALLOCATIONS',
  'NUMBER_SERIES_EXHAUSTED',
  'OPENING_SET_ACTIVE',
  'OPENING_FILE_TOO_LARGE',
  'AMOUNT_OUT_OF_RANGE',
  'CREDIT_DATE_IN_FUTURE',
  'UNIT_NOT_BILLABLE',
  'MEMBER_NOT_BILLABLE',
  'RUN_NOT_DUE',
  'PROPERTY_ARCHIVED',
];

describe('BIL-09 billing error messages', () => {
  it('BIL-09: every billing error code the screens translate has a message', () => {
    for (const code of BILLING_CODES) {
      expect(errorMessageKey(code), code).toBe(`errors.${code}`);
      expect(keys[`errors.${code}`], code).toBeTruthy();
    }
  });

  it('BIL-09: the two codes the invoice endpoints return have their own messages (m5)', () => {
    expect(errorMessageKey('TAX_REGISTRATION_REQUIRED')).toBe('errors.TAX_REGISTRATION_REQUIRED');
    expect(keys['errors.TAX_REGISTRATION_REQUIRED']).toBeTruthy();
    expect(errorMessageKey('UNIT_BLOCKED')).toBe('errors.UNIT_BLOCKED');
    expect(keys['errors.UNIT_BLOCKED']).toBeTruthy();
  });

  it('BIL-09: an unknown code falls back to the generic message', () => {
    expect(errorMessageKey('SOMETHING_NEW')).toBe('common.error');
  });
});
