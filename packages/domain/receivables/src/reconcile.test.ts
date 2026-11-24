import { describe, expect, it } from 'vitest';
import { seriesFindings, balanceFinding } from './reconcile';

describe('R-01 nightly reconciliation of a number series (findings only, never corrected)', () => {
  it('R-01: Given a gapless series with next number after the last, When it is checked, Then there is no finding', () => {
    expect(seriesFindings([1, 2, 3], 4)).toEqual([]);
    expect(seriesFindings([], 1)).toEqual([]);
  });

  it('R-01: Given a gap in the sequence, When it is checked, Then one series_gap finding names the missing number', () => {
    expect(seriesFindings([1, 2, 4], 5)).toEqual([{ kind: 'series_gap', missing: 3 }]);
  });

  it('R-01: Given a duplicated sequence number, When it is checked, Then one series_duplicate finding names it', () => {
    expect(seriesFindings([1, 2, 2, 3], 4)).toEqual([{ kind: 'series_duplicate', sequenceNo: 2 }]);
  });

  it('R-01: Given a next number that is not the last number plus one, When it is checked, Then one series_next_number finding', () => {
    expect(seriesFindings([1, 2, 3], 3)).toEqual([{ kind: 'series_next_number', expected: 4, actual: 3 }]);
  });

  it('M1 (BR-MNY-05): Given a series configured to start at 50 and unused, When it is checked, Then there is no finding', () => {
    expect(seriesFindings([], 50, 50)).toEqual([]);
  });

  it('M1 (BR-MNY-05): Given a series starting at 50 with 50 to 52 issued, When it is checked, Then there is no finding', () => {
    expect(seriesFindings([50, 51, 52], 53, 50)).toEqual([]);
  });

  it('M1: Given a series starting at 50 with 51 missing, When it is checked, Then one series_gap finding names the range 51', () => {
    expect(seriesFindings([50, 52], 53, 50)).toEqual([{ kind: 'series_gap', missing: 51 }]);
  });

  it('M1: Given a gap of two numbers, When it is checked, Then one range finding names both (missing and through)', () => {
    expect(seriesFindings([50, 53], 54, 50)).toEqual([{ kind: 'series_gap', missing: 51, through: 52 }]);
  });

  it('M1: Given an unused series starting at 50 whose next number is 1, When it is checked, Then the next number finding expects 50', () => {
    expect(seriesFindings([], 1, 50)).toEqual([{ kind: 'series_next_number', expected: 50, actual: 1 }]);
  });

  it('R-01: Given a cached balance equal to the recomputed one, When it is compared, Then there is no finding', () => {
    expect(balanceFinding(100n, 100n)).toBeNull();
  });

  it('R-01: Given a cached balance that differs from the recomputed one, When it is compared, Then the finding carries both paise', () => {
    expect(balanceFinding(100n, 90n)).toEqual({ kind: 'balance_mismatch', expected: '90', actual: '100' });
  });
});
