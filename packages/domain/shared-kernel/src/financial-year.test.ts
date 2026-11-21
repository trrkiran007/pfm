import { describe, expect, it } from 'vitest';
import { financialYearOf } from './financial-year';
import { parseLocalDate } from './local-date';

const fy = (date: string, startMonth?: number) => financialYearOf(parseLocalDate(date), startMonth);

describe('BR-MNY-05 financial year (default April-March)', () => {
  it('BR-MNY-05: 2026-03-31 belongs to 2025-26', () => {
    expect(fy('2026-03-31')).toEqual({ label: '2025-26', start: '2025-04-01', end: '2026-03-31' });
  });

  it('BR-MNY-05: 2026-04-01 starts 2026-27', () => {
    expect(fy('2026-04-01')).toEqual({ label: '2026-27', start: '2026-04-01', end: '2027-03-31' });
  });

  it('BR-MNY-05: century rollover label uses two digits', () => {
    expect(fy('2099-06-01').label).toBe('2099-00');
  });

  it('BR-MNY-05: startMonth 1 gives a calendar year labelled with the year', () => {
    expect(fy('2026-12-31', 1)).toEqual({ label: '2026', start: '2026-01-01', end: '2026-12-31' });
    expect(fy('2026-01-01', 1).label).toBe('2026');
  });

  it('BR-MNY-05: other start months (October) and February end in leap years', () => {
    expect(fy('2026-10-01', 10)).toEqual({ label: '2026-27', start: '2026-10-01', end: '2027-09-30' });
    expect(fy('2027-02-10', 3)).toEqual({ label: '2026-27', start: '2026-03-01', end: '2027-02-28' });
    expect(fy('2028-01-10', 3).end).toBe('2028-02-29');
  });

  it('BR-MNY-05: invalid startMonth throws', () => {
    for (const m of [0, 13, -1, 1.5, NaN]) {
      expect(() => fy('2026-01-01', m), String(m)).toThrow(RangeError);
    }
  });
});
