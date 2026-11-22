import { financialYearOf, type LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { financialYearCode, formatNumber, NUMBER_MAX_LENGTH, normalizePrefix } from './number-series';
import { validateBankDetails, validateTaxRegistration, maskBankDetails } from './collecting-entity';

/**
 * Independent checks for I4 slice 1 (ADM-04, OQ-69, BR-MNY-05, RWA-01): the year code agrees with the shared financial
 * year for every start month, a number never exceeds 16 characters, and the bank and tax inputs reject what they should.
 */
describe('BR-MNY-05 / OQ-69 the financial year code agrees with the shared financial year', () => {
  it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
    'BR-MNY-05: start month %i: the code is the start and end years of financialYearOf',
    (month) => {
      const fy = financialYearOf('2026-12-15' as LocalDate, month);
      const startYear = Number(fy.start.slice(0, 4));
      const endYear = Number(fy.end.slice(0, 4));
      const code = financialYearCode(startYear, month);
      expect(code).toBe(`${String(startYear % 100).padStart(2, '0')}${String(endYear % 100).padStart(2, '0')}`);
    },
  );
});

describe('OQ-69 a formatted number is at most 16 characters of letters, digits, hyphen and slash', () => {
  it('OQ-69: the longest prefix with the highest sequence fits, and one more digit is refused', () => {
    const longest = formatNumber({ prefix: 'AB-9', financialYearCode: '2627', sequence: 999999 });
    expect(longest.ok && longest.value).toBe('AB-9/2627/999999');
    expect(longest.ok && longest.value.length).toBeLessThanOrEqual(NUMBER_MAX_LENGTH);
    expect(formatNumber({ prefix: 'ABCD', financialYearCode: '2627', sequence: 1_000_000 }).ok).toBe(false);
  });
  it.each(['', 'ABCDE', 'A/B', 'A B', 'IN_V', 'IN.V', 'ınvé', 'A\u0000'])(
    'OQ-69: the prefix %j is refused',
    (value) => {
      expect(normalizePrefix(value).ok).toBe(false);
    },
  );
});

describe('RWA-01 bank and tax input', () => {
  const good = {
    accountHolderName: 'Synthetic Trust',
    accountNumber: '123456789012',
    ifsc: 'HDFC0001234',
    bankName: 'Bank',
  };
  it.each([
    ['five digit account', { accountNumber: '12345' }],
    ['nineteen digit account', { accountNumber: '1'.repeat(19) }],
    ['lettered account', { accountNumber: '12345A789' }],
    ['arabic-indic digits', { accountNumber: '١٢٣٤٥٦' }],
    ['ifsc without the zero', { ifsc: 'HDFC1001234' }],
    ['ifsc too short', { ifsc: 'HDFC000123' }],
    ['blank holder', { accountHolderName: '   ' }],
  ])('RWA-01: %s is refused', (_name, over) => {
    expect(validateBankDetails({ ...good, ...over }).ok).toBe(false);
  });
  it('RWA-01: the mask shows only the last four digits and keeps the length', () => {
    const m = maskBankDetails({ ...good, accountNumber: '9876543210123456' });
    expect(m.accountNumberMasked).toBe('XXXXXXXXXXXX3456');
  });
  it.each(['29ABCDE1234F1Z', '29ABCDE1234F1Z55', '29abcde1234f1y5', '00ABCDE1234F0Z5'])(
    'RWA-01: the tax registration %s is refused',
    (value) => {
      expect(validateTaxRegistration(value).ok).toBe(false);
    },
  );
});
