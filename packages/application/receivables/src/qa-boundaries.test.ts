import type { LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { startYearOn, statusOf, toSeriesDto } from './dto';
import type { NumberSeriesRow } from './ports';

/**
 * Independent boundary checks for I4 slice 1 (OQ-67, BR-MNY-05, BR-MNY-06, ADM-04): the financial year a date belongs to
 * for every start month, the status of an entity on the days around its dates, and the display label of a series.
 */
const d = (v: string) => v as LocalDate;

describe('BR-MNY-05 / BR-MNY-06 the financial year of a date, for every start month', () => {
  it.each(Array.from({ length: 12 }, (_, i) => i + 1))(
    'BR-MNY-05: with start month %i the year turns on the first of that month and not a day earlier',
    (month) => {
      const mm = String(month).padStart(2, '0');
      const prevMonth = month === 1 ? 12 : month - 1;
      const prevYear = month === 1 ? 2025 : 2026;
      const lastOfPrev = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
      expect(startYearOn(d(`2026-${mm}-01`), month)).toBe(2026);
      expect(startYearOn(d(`${prevYear}-${String(prevMonth).padStart(2, '0')}-${lastOfPrev}`), month)).toBe(2025);
    },
  );

  it('BR-MNY-05: 31 March 2027 and 1 April 2027 fall in different April-start years; 29 February 2028 is in 2027', () => {
    expect(startYearOn(d('2027-03-31'), 4)).toBe(2026);
    expect(startYearOn(d('2027-04-01'), 4)).toBe(2027);
    expect(startYearOn(d('2028-02-29'), 4)).toBe(2027);
  });
});

describe('OQ-67 the status of a collecting entity on the days around its dates', () => {
  const base = { effectiveFrom: d('2026-11-23'), effectiveTo: null, cancelledAt: null };
  it('OQ-67: scheduled the day before its date, in force on its date', () => {
    expect(statusOf(base, d('2026-11-22'))).toBe('scheduled');
    expect(statusOf(base, d('2026-11-23'))).toBe('in_force');
  });
  it('OQ-67: the predecessor is in force the day before the change and ended on the change date (end is exclusive)', () => {
    const predecessor = { effectiveFrom: d('2024-04-01'), effectiveTo: d('2026-11-23'), cancelledAt: null };
    expect(statusOf(predecessor, d('2026-11-22'))).toBe('in_force');
    expect(statusOf(predecessor, d('2026-11-23'))).toBe('ended');
  });
  it('OQ-67: a cancelled change is cancelled whatever the date', () => {
    expect(statusOf({ ...base, cancelledAt: new Date() }, d('2026-11-22'))).toBe('cancelled');
    expect(statusOf({ ...base, cancelledAt: new Date() }, d('2030-01-01'))).toBe('cancelled');
  });
});

describe('ADM-04 the financial year label of a series', () => {
  const row = (financialYear: number): NumberSeriesRow => ({
    id: 'a',
    tenantId: 't',
    propertyId: 'p',
    collectingEntityId: 'e',
    series: 'invoice',
    financialYear,
    taxRegistration: null,
    prefix: 'INV',
    nextNumber: 1,
    startNumber: 1,
    firstUsedAt: null,
    retiredAt: null,
    version: 1,
  });
  it('ADM-04: an April-start year is labelled start and end year, and the century turns correctly', () => {
    expect(toSeriesDto(row(2026)).financialYearLabel).toBe('2026-27');
    expect(toSeriesDto(row(2099)).financialYearLabel).toBe('2099-00');
  });
});
