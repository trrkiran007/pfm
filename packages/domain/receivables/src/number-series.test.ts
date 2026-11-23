import { describe, expect, it } from 'vitest';
import { financialYearOf, localDateInZone, parseLocalDate } from '@propsquare/shared-kernel';
import {
  allocateSequence,
  changeSeries,
  financialYearCode,
  financialYearLabel,
  firstFreeDefaultPrefix,
  formatNumber,
  initialSeriesYear,
  normalizePrefix,
  seriesStartYear,
  validateNextNumber,
} from './number-series';

describe('ADM-04 / OQ-69 prefix format', () => {
  it('OQ-69: a prefix is stored in upper case, one to four letters, digits or hyphens', () => {
    expect(normalizePrefix('inv')).toEqual({ ok: true, value: 'INV' });
    expect(normalizePrefix('GM-1')).toEqual({ ok: true, value: 'GM-1' });
  });

  it.each([
    ['a German sharp s (upper-cases to SS)', 'ß'],
    ['a dotless i (upper-cases to I)', 'ıN'],
    ['a long s (upper-cases to S)', 'ſ'],
  ])(
    'D3 / OQ-69: a non-ASCII letter is refused before the upper-casing, not folded into ASCII: %s',
    (_label, value) => {
      expect(normalizePrefix(value).ok).toBe(false);
    },
  );

  it.each([
    ['empty', ''],
    ['five characters', 'ABCDE'],
    ['a slash', 'A/B'],
    ['a space', 'A B'],
    ['a dot', 'A.B'],
  ])('OQ-69: rejects a prefix with %s', (_label, value) => {
    expect(normalizePrefix(value).ok).toBe(false);
  });
});

describe('BR-MNY-05 financial year of a series (property-local dates, OQ-01)', () => {
  it('BR-MNY-05: a date on 31 March belongs to the year that started the previous April (April start)', () => {
    const fy = financialYearOf(parseLocalDate('2026-03-31'), 4);
    expect(seriesStartYear(fy)).toBe(2025);
    expect(financialYearCode(2025, 4)).toBe('2526');
  });

  it('BR-MNY-05: 1 April starts a new financial year', () => {
    const fy = financialYearOf(parseLocalDate('2026-04-01'), 4);
    expect(seriesStartYear(fy)).toBe(2026);
    expect(financialYearCode(2026, 4)).toBe('2627');
  });

  it('BR-MNY-06: the year boundary is taken in the property timezone, not UTC', () => {
    // 2026-03-31T20:00Z is 2026-04-01 01:30 in Asia/Kolkata: the new financial year has started.
    const today = localDateInZone(new Date('2026-03-31T20:00:00Z'), 'Asia/Kolkata');
    expect(seriesStartYear(financialYearOf(today, 4))).toBe(2026);
  });

  it('BR-MNY-05: a January start year has the same start and end year in its code', () => {
    expect(financialYearCode(2026, 1)).toBe('2626');
  });
});

describe('ADR-0008 / OQ-69 formatted number (letters, digits, hyphen, slash; at most 16 characters)', () => {
  it('OQ-69: a formatted number reads PREFIX/YYYY/NNNNNN', () => {
    expect(formatNumber({ prefix: 'INV', financialYearCode: '2627', sequence: 1 })).toEqual({
      ok: true,
      value: 'INV/2627/000001',
    });
  });

  it('OQ-69: the longest allowed prefix still fits in 16 characters', () => {
    const r = formatNumber({ prefix: 'ABCD', financialYearCode: '2627', sequence: 999_999 });
    expect(r.ok && r.value).toBe('ABCD/2627/999999');
    expect(r.ok && r.value.length).toBe(16);
  });

  it('BR-MNY-05: sequence 1000000 is exhausted, never a 17 character number', () => {
    const r = formatNumber({ prefix: 'INV', financialYearCode: '2627', sequence: 1_000_000 });
    expect(!r.ok && r.error.code).toBe('NUMBER_SERIES_EXHAUSTED');
  });
});

describe('BR-MNY-05 allocation arithmetic (the row lock is taken by infrastructure)', () => {
  it('BR-MNY-05: allocating takes the next number and stores the following one', () => {
    expect(allocateSequence(1)).toEqual({ ok: true, value: { sequence: 1, nextNumber: 2 } });
  });

  it('BR-MNY-05: the last allocatable number is 999999', () => {
    expect(allocateSequence(999_999)).toEqual({ ok: true, value: { sequence: 999_999, nextNumber: 1_000_000 } });
    expect(allocateSequence(1_000_000).ok).toBe(false);
  });
});

describe('ADM-04 / OQ-68 series settings are locked after first use', () => {
  it('ADM-04: prefix and next number may change before the first use', () => {
    const r = changeSeries({ prefix: 'INV', nextNumber: 1, firstUsedAt: null }, { prefix: 'NEW', nextNumber: 50 });
    expect(r).toEqual({ ok: true, value: { prefix: 'NEW', nextNumber: 50 } });
  });

  it('OQ-68: after the first use a prefix change is refused with NUMBER_SERIES_IN_USE', () => {
    const r = changeSeries({ prefix: 'INV', nextNumber: 9, firstUsedAt: '2026-04-02T10:00:00Z' }, { prefix: 'NEW' });
    expect(!r.ok && r.error.code).toBe('NUMBER_SERIES_IN_USE');
  });

  it('OQ-68: after the first use a next-number change is refused too', () => {
    const r = changeSeries({ prefix: 'INV', nextNumber: 9, firstUsedAt: '2026-04-02T10:00:00Z' }, { nextNumber: 20 });
    expect(!r.ok && r.error.code).toBe('NUMBER_SERIES_IN_USE');
  });

  it('OQ-68: after the first use, restating the same prefix is not a change and is accepted', () => {
    const r = changeSeries({ prefix: 'INV', nextNumber: 9, firstUsedAt: '2026-04-02T10:00:00Z' }, { prefix: 'INV' });
    expect(r.ok).toBe(true);
  });

  it('ADM-04: a next number must be an integer from 1 to 1000000', () => {
    expect(validateNextNumber(1).ok).toBe(true);
    expect(validateNextNumber(0).ok).toBe(false);
    expect(validateNextNumber(1.5).ok).toBe(false);
    expect(validateNextNumber(1_000_001).ok).toBe(false);
  });
});

describe('OQ-83 default prefixes: the first free of the pattern', () => {
  it('OQ-83: with nothing taken the invoice default is INV and the opening default is OPN', () => {
    expect(firstFreeDefaultPrefix('invoice', new Set())).toBe('INV');
    expect(firstFreeDefaultPrefix('opening', new Set())).toBe('OPN');
  });

  it('OQ-83: the invoice pattern runs INV, INV2 to INV9, then IN10 to IN99; the opening pattern runs OPN, OPN2 to OPN9, then OP10 to OP99', () => {
    const invoice = ['INV', ...Array.from({ length: 8 }, (_, i) => `INV${i + 2}`)];
    expect(firstFreeDefaultPrefix('invoice', new Set(invoice))).toBe('IN10');
    expect(firstFreeDefaultPrefix('invoice', new Set(['INV']))).toBe('INV2');
    const opening = ['OPN', ...Array.from({ length: 8 }, (_, i) => `OPN${i + 2}`)];
    expect(firstFreeDefaultPrefix('opening', new Set(opening))).toBe('OP10');
  });

  it('OQ-83: a taken prefix is skipped whatever its series kind, and the pattern ends with no default left', () => {
    const everyInvoiceDefault = new Set<string>([
      'INV',
      ...Array.from({ length: 8 }, (_, i) => `INV${i + 2}`),
      ...Array.from({ length: 90 }, (_, i) => `IN${i + 10}`),
    ]);
    expect(firstFreeDefaultPrefix('invoice', everyInvoiceDefault)).toBeNull();
    expect(firstFreeDefaultPrefix('opening', new Set(['OPN']))).toBe('OPN2');
  });
});

describe('OQ-82 financial year code and label honour the start month', () => {
  it('OQ-82: a January start labels the year with its one calendar year; April labels start-end', () => {
    expect(financialYearLabel(2025, 1)).toBe('2025');
    expect(financialYearLabel(2024, 4)).toBe('2024-25');
    expect(financialYearLabel(2099, 4)).toBe('2099-00');
  });
});

describe('OQ-66 / BR-MNY-05 the initial series is for the year of the later of the start date and today', () => {
  it('OQ-66: a back-dated first entity takes the financial year of today, not of its start date', () => {
    expect(
      initialSeriesYear({
        effectiveFrom: parseLocalDate('2024-04-01'),
        today: parseLocalDate('2026-11-22'),
        financialYearStartMonth: 4,
      }),
    ).toBe(2026);
  });

  it('OQ-66: a start date after today takes the year of the start date', () => {
    expect(
      initialSeriesYear({
        effectiveFrom: parseLocalDate('2027-01-15'),
        today: parseLocalDate('2026-11-22'),
        financialYearStartMonth: 1,
      }),
    ).toBe(2027);
  });
});
