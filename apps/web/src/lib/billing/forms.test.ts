import { describe, expect, it } from 'vitest';
import {
  basisPointsToPercentInput,
  buildChargeHeadLines,
  buildFeePlanLines,
  buildInvoiceLines,
  defaultStatementRange,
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

describe('BIL-01 tax rate display', () => {
  it('BIL-01: stored basis points show as the percentage the staff typed', () => {
    expect(basisPointsToPercentInput(1800)).toBe('18');
    expect(basisPointsToPercentInput(1850)).toBe('18.5');
    expect(basisPointsToPercentInput(1805)).toBe('18.05');
    expect(basisPointsToPercentInput(0)).toBe('0');
    expect(basisPointsToPercentInput(10000)).toBe('100');
  });
});

describe('BIL-08 ad-hoc invoice lines', () => {
  it('BIL-08: lines map to the API shape with integer paise and basis points', () => {
    expect(
      buildInvoiceLines([
        { description: 'Clubhouse repair', hsnSac: ' 9954 ', taxPercent: '18', amount: '1,500.50' },
        { description: 'Key replacement', hsnSac: '', taxPercent: '0', amount: '250' },
      ]),
    ).toEqual({
      ok: true,
      lines: [
        { description: 'Clubhouse repair', hsnSac: '9954', taxRateBp: 1800, amountMinor: 150050 },
        { description: 'Key replacement', hsnSac: null, taxRateBp: 0, amountMinor: 25000 },
      ],
    });
  });

  it('BIL-08: a line needs a description, a valid tax rate and an amount; the first bad row is named', () => {
    expect(buildInvoiceLines([{ description: ' ', hsnSac: '', taxPercent: '18', amount: '1' }])).toEqual({
      ok: false,
      rowIndex: 0,
      messageKey: 'billing.form.descriptionRequired',
    });
    expect(buildInvoiceLines([{ description: 'A', hsnSac: '', taxPercent: '101', amount: '1' }])).toEqual({
      ok: false,
      rowIndex: 0,
      messageKey: 'billing.form.invalidTax',
    });
    expect(buildInvoiceLines([{ description: 'A', hsnSac: '', taxPercent: '18', amount: '0' }])).toEqual({
      ok: false,
      rowIndex: 0,
      messageKey: 'billing.form.invalidAmount',
    });
    expect(buildInvoiceLines([])).toEqual({ ok: false, rowIndex: -1, messageKey: 'billing.form.linesRequired' });
  });
});

describe('m6 ad-hoc invoice lines name a charge head', () => {
  const HEAD = '0196f3a0-0000-7000-8000-00000000000c';

  it('m6: each line sends its charge head and amount; a blank description is left for the server to default', () => {
    expect(
      buildChargeHeadLines([
        { chargeHeadId: HEAD, description: ' Water ', amount: '1,500.50' },
        { chargeHeadId: HEAD, description: '', amount: '250' },
      ]),
    ).toEqual({
      ok: true,
      lines: [
        { chargeHeadId: HEAD, description: 'Water', amountMinor: 150050 },
        { chargeHeadId: HEAD, amountMinor: 25000 },
      ],
    });
  });

  it('m6: no tax rate or HSN code is built on the client: the lines carry none', () => {
    const built = buildChargeHeadLines([{ chargeHeadId: HEAD, description: '', amount: '10' }]);
    expect(built.ok).toBe(true);
    if (built.ok) expect(Object.keys(built.lines[0]!).sort()).toEqual(['amountMinor', 'chargeHeadId']);
  });

  it('m6: a line needs a charge head and a positive amount; the first bad row is named', () => {
    expect(buildChargeHeadLines([{ chargeHeadId: '', description: '', amount: '1' }])).toEqual({
      ok: false,
      rowIndex: 0,
      messageKey: 'billing.form.chargeHeadRequired',
    });
    expect(buildChargeHeadLines([{ chargeHeadId: HEAD, description: '', amount: '0' }])).toEqual({
      ok: false,
      rowIndex: 0,
      messageKey: 'billing.form.invalidAmount',
    });
    expect(buildChargeHeadLines([])).toEqual({ ok: false, rowIndex: -1, messageKey: 'billing.form.linesRequired' });
  });
});

describe('BIL-13 default statement range', () => {
  it('BIL-13: the default range runs from the first of the month to today', () => {
    expect(defaultStatementRange('2026-11-25')).toEqual({ from: '2026-11-01', to: '2026-11-25' });
    expect(defaultStatementRange('2027-01-01')).toEqual({ from: '2027-01-01', to: '2027-01-01' });
  });
});
