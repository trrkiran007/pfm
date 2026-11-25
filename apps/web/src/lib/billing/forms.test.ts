import { describe, expect, it } from 'vitest';
import {
  buildFeePlanLines,
  hsnSacOrNull,
  minorToRupeeInput,
  percentToBasisPoints,
  rupeesToMinor,
} from './forms';

describe('BIL-01 charge head tax rate and HSN or SAC', () => {
  it('BIL-01: a percentage becomes basis points with string arithmetic', () => {
    expect(percentToBasisPoints('18')).toBe(1800);
    expect(percentToBasisPoints('18.5')).toBe(1850);
    expect(percentToBasisPoints('0.01')).toBe(1);
    expect(percentToBasisPoints('100')).toBe(10000);
    expect(percentToBasisPoints('100.01')).toBeNull();
    expect(percentToBasisPoints('-1')).toBeNull();
    expect(percentToBasisPoints('abc')).toBeNull();
  });

  it('BIL-01: HSN or SAC input is trimmed and blank means none', () => {
    expect(hsnSacOrNull(' 9954 ')).toBe('9954');
    expect(hsnSacOrNull('   ')).toBeNull();
  });
});

describe('BR-MNY-01 money input', () => {
  it('BR-MNY-01: rupees entered by staff become integer paise; more than two decimals or zero are refused', () => {
    expect(rupeesToMinor('500')).toBe(50000);
    expect(rupeesToMinor('1,234.5')).toBe(123450);
    expect(rupeesToMinor('0.01')).toBe(1);
    expect(rupeesToMinor('0')).toBeNull();
    expect(rupeesToMinor('1.234')).toBeNull();
    expect(rupeesToMinor('')).toBeNull();
  });

  it('BR-MNY-01: a stored paise amount prefills a rupee field exactly', () => {
    expect(minorToRupeeInput(50000)).toBe('500.00');
    expect(minorToRupeeInput(1)).toBe('0.01');
    expect(minorToRupeeInput(123450)).toBe('1234.50');
  });
});

describe('BIL-02 fee plan lines', () => {
  it('BIL-02: each line kind maps to its API shape with integer paise', () => {
    const built = buildFeePlanLines([
      { kind: 'fixed', chargeHeadId: 'h1', amount: '500' },
      { kind: 'per_area', chargeHeadId: 'h2', rate: '2.5', uom: 'sqft' },
      { kind: 'per_unit_type', chargeHeadId: 'h3', unitTypeId: 'u1', amount: '1200' },
    ]);
    expect(built).toEqual({
      ok: true,
      lines: [
        { kind: 'fixed', chargeHeadId: 'h1', amountMinor: 50000 },
        { kind: 'per_area', chargeHeadId: 'h2', ratePerUnitMinor: 250, rateUom: 'sqft' },
        { kind: 'per_unit_type', chargeHeadId: 'h3', unitTypeId: 'u1', amountMinor: 120000 },
      ],
    });
  });

  it('BIL-02: a line with a bad amount names its row and is not sent', () => {
    const built = buildFeePlanLines([
      { kind: 'fixed', chargeHeadId: 'h1', amount: '500' },
      { kind: 'fixed', chargeHeadId: 'h1', amount: '0' },
    ]);
    expect(built).toEqual({ ok: false, rowIndex: 1, messageKey: 'billing.form.invalidAmount' });
  });

  it('BIL-02: a line without a charge head is refused before any request', () => {
    const built = buildFeePlanLines([{ kind: 'fixed', chargeHeadId: '', amount: '500' }]);
    expect(built).toEqual({ ok: false, rowIndex: 0, messageKey: 'billing.form.chargeHeadRequired' });
  });

  it('BIL-02: a fee plan needs at least one line', () => {
    expect(buildFeePlanLines([])).toEqual({ ok: false, rowIndex: -1, messageKey: 'billing.form.linesRequired' });
  });
});
