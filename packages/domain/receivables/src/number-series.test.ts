import { describe, expect, it } from 'vitest';
import { financialYearOf, localDateInZone, parseLocalDate } from '@propsquare/shared-kernel';
import {
  allocateSequence,
  changeSeries,
  financialYearCode,
  formatNumber,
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
