import { describe, expect, it } from 'vitest';
import { chargeHeadValues } from './charge-head';

const base = {
  name: 'Maintenance',
  taxRateBp: 1800,
  hsnSac: '997212',
  ledgerCode: 'GL-4100',
  allocationPriority: 10,
};

const invalidField = (r: ReturnType<typeof chargeHeadValues>, field: string) =>
  r.ok === false && r.error.details?.some((d) => d['field'] === field);

describe('BIL-01 charge head values', () => {
  it('BIL-01: a valid head keeps its name, tax rate in basis points, HSN/SAC, ledger code and priority', () => {
    expect(chargeHeadValues(base)).toEqual({
      ok: true,
      value: { name: 'Maintenance', taxRateBp: 1800, hsnSac: '997212', ledgerCode: 'GL-4100', allocationPriority: 10 },
    });
  });

  it.each([
    [0, true],
    [1800, true],
    [10000, true],
    [-1, false],
    [10001, false],
    [18.5, false],
  ])('BIL-01: tax rate %s basis points is accepted: %s (0 is allowed, 0 to 10000 only)', (taxRateBp, accepted) => {
    expect(chargeHeadValues({ ...base, taxRateBp }).ok).toBe(accepted);
  });

  it('BIL-01: a tax rate given as text is refused, never coerced', () => {
    expect(chargeHeadValues({ ...base, taxRateBp: '1800' as unknown as number }).ok).toBe(false);
  });

  it.each([
    ['', false],
    ['   ', false],
    ['A', true],
    ['x'.repeat(100), true],
    ['x'.repeat(101), false],
    ['bad\u0000name', false],
  ])('BIL-01: name %j is accepted: %s (trimmed, 1 to 100 characters, no NUL)', (name, accepted) => {
    expect(chargeHeadValues({ ...base, name }).ok).toBe(accepted);
  });

  it('M1 / BIL-01: HSN/SAC is checked for ASCII first, then trimmed; a letter code is refused (the invoice rule is digits)', () => {
    const sharpS = chargeHeadValues({ ...base, hsnSac: 'ß1234' });
    expect(invalidField(sharpS, 'hsnSac')).toBe(true);
    const letters = chargeHeadValues({ ...base, hsnSac: ' ab1234 ' });
    expect(invalidField(letters, 'hsnSac')).toBe(true);
    const padded = chargeHeadValues({ ...base, hsnSac: ' 1234 ' });
    expect(padded.ok && padded.value.hsnSac).toBe('1234');
  });

  it.each([
    ['1', false],
    ['12', true],
    ['1234', true],
    ['12345678', true],
    ['123456789', false],
    ['12 34', false],
  ])('M1 / BIL-01: HSN/SAC %j is accepted: %s (2 to 8 digits, the invoice rule)', (hsnSac, accepted) => {
    expect(chargeHeadValues({ ...base, hsnSac }).ok).toBe(accepted);
  });

  it('BIL-01: an absent HSN/SAC and an absent ledger code are stored as null', () => {
    const r = chargeHeadValues({ ...base, hsnSac: null, ledgerCode: null });
    expect(r.ok && r.value.hsnSac).toBe(null);
    expect(r.ok && r.value.ledgerCode).toBe(null);
  });

  it.each([
    ['', false],
    ['GL 4100', false],
    ['GL-4100', true],
    ['ü4100', false],
    ['x'.repeat(32), true],
    ['x'.repeat(33), false],
  ])(
    'BIL-01: ledger code %j is accepted: %s (ASCII letters, digits, dot, hyphen, underscore; 1 to 32)',
    (ledgerCode, accepted) => {
      expect(chargeHeadValues({ ...base, ledgerCode }).ok).toBe(accepted);
    },
  );

  it.each([
    [0, false],
    [1, true],
    [1000, true],
    [1001, false],
    [1.5, false],
  ])('BIL-01: allocation priority %s is accepted: %s (whole number 1 to 1000)', (allocationPriority, accepted) => {
    expect(chargeHeadValues({ ...base, allocationPriority }).ok).toBe(accepted);
  });
});
