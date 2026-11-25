import { describe, expect, it } from 'vitest';
import { areaHundredths } from './unit-area';

describe('BIL-02 / BR-BIL-02 a unit area in integer hundredths (one definition for both composition roots, M7)', () => {
  it('BIL-02: Given a two-place decimal area, When it is read, Then it is the integer hundredths', () => {
    expect(areaHundredths('2.5')).toBe(250n);
    expect(areaHundredths('1000.25')).toBe(100025n);
  });

  it('BIL-02: Given a whole area or no area, When it is read, Then a whole area is hundredths and no area is null', () => {
    expect(areaHundredths('100')).toBe(10000n);
    expect(areaHundredths(null)).toBeNull();
  });
});
