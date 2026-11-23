import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import { occupiedDaysInPeriod, proRataMinor } from './pro-rata';

const d = (s: string) => parseLocalDate(s);

describe('BR-BIL-07 pro-rata = cycle amount x occupied days / days in cycle, half-up', () => {
  it.each([
    // [cycle amount paise, occupied days, days in cycle, expected paise]
    [100000n, 15, 30, 50000n],
    [100000n, 30, 30, 100000n],
    [100000n, 0, 30, 0n],
    [1000n, 1, 3, 333n], // 333.33 rounds down
    [1000n, 2, 3, 667n], // 666.67 rounds up
    [5n, 1, 2, 3n], // exactly 2.5 rounds half-up to 3
    [1n, 1, 2, 1n], // 0.5 rounds up to 1
  ])('BR-BIL-07: %s paise x %s of %s days = %s paise', (amount, occupied, days, expected) => {
    expect(proRataMinor(amount, occupied, days)).toBe(expected);
  });

  it('BR-BIL-07 / BR-MNY-01: the result is a bigint of paise, never a floating-point number', () => {
    expect(typeof proRataMinor(100000n, 7, 31)).toBe('bigint');
  });

  it('BR-BIL-07: occupied days must lie within the cycle and the cycle must have days', () => {
    expect(() => proRataMinor(100000n, 31, 30)).toThrow(RangeError);
    expect(() => proRataMinor(100000n, -1, 30)).toThrow(RangeError);
    expect(() => proRataMinor(100000n, 1, 0)).toThrow(RangeError);
  });
});

describe('BR-BIL-07 / OQ-75 occupied days for a move-in (pure; the flagged behaviour is BIL-14, slice 9)', () => {
  const april = { start: d('2027-04-01'), end: d('2027-04-30') };
  it.each([
    ['2027-03-15', 30], // moved in before the period: the whole period
    ['2027-04-01', 30], // on the first day: the whole period
    ['2027-04-16', 15], // 16th to 30th inclusive
    ['2027-04-30', 1], // on the last day: one day
    ['2027-05-02', 0], // after the period: nothing
  ])('OQ-75: a move-in on %s occupies %s days of April 2027', (moveIn, expected) => {
    expect(occupiedDaysInPeriod(d(moveIn), april)).toBe(expected);
  });
});
