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

  it('R-01: Given a cached balance equal to the recomputed one, When it is compared, Then there is no finding', () => {
    expect(balanceFinding(100n, 100n)).toBeNull();
  });

  it('R-01: Given a cached balance that differs from the recomputed one, When it is compared, Then the finding carries both paise', () => {
    expect(balanceFinding(100n, 90n)).toEqual({ kind: 'balance_mismatch', expected: '90', actual: '100' });
  });
});
