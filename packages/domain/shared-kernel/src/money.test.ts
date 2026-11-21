import { describe, expect, it } from 'vitest';
import {
  add,
  allocateByWeights,
  compare,
  divideHalfUp,
  equals,
  isNegative,
  isPositive,
  isZero,
  max,
  min,
  money,
  moneyFromMinor,
  multiplyRatio,
  negate,
  percentOfBasisPoints,
  subtract,
  sum,
  toMinorString,
  zero,
} from './money';

const inr = (n: bigint) => money(n, 'INR');

describe('BR-MNY-01 money is bigint minor units only', () => {
  it('BR-MNY-01: rejects a non-bigint amount at construction', () => {
    expect(() => money(100 as unknown as bigint, 'INR')).toThrow(TypeError);
    expect(() => money('100' as unknown as bigint, 'INR')).toThrow(TypeError);
  });

  it('BR-MNY-01: rejects invalid currency codes', () => {
    expect(() => money(1n, 'inr')).toThrow(TypeError);
    expect(() => money(1n, 'INRR')).toThrow(TypeError);
  });

  it('BR-MNY-01: money values are frozen', () => {
    const m = inr(5n);
    expect(Object.isFrozen(m)).toBe(true);
  });

  it('BR-MNY-01: moneyFromMinor accepts safe integers, integer strings and bigints', () => {
    for (const v of [100, '100', '-100', 100n, 0]) {
      const r = moneyFromMinor(v, 'INR');
      expect(r.ok).toBe(true);
    }
    const big = moneyFromMinor('9007199254740993', 'INR');
    expect(big.ok && big.value.amountMinor).toBe(9007199254740993n);
  });

  it('BR-MNY-01: moneyFromMinor rejects floats, unsafe integers, NaN and decimal strings', () => {
    for (const v of [1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '1.5', '1e3', '', ' 12', 'abc']) {
      const r = moneyFromMinor(v, 'INR');
      expect(r.ok, String(v)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('BR-MNY-01: moneyFromMinor rejects a bad currency', () => {
    const r = moneyFromMinor(1, 'rs');
    expect(r.ok).toBe(false);
  });
});

describe('BR-MNY-01 arithmetic and currency safety', () => {
  it('BR-MNY-01: add, subtract, negate, sum', () => {
    expect(add(inr(100n), inr(250n)).amountMinor).toBe(350n);
    expect(subtract(inr(100n), inr(250n)).amountMinor).toBe(-150n);
    expect(negate(inr(7n)).amountMinor).toBe(-7n);
    expect(sum([inr(1n), inr(2n), inr(3n)], 'INR').amountMinor).toBe(6n);
    expect(sum([], 'INR')).toEqual(zero('INR'));
  });

  it('BR-MNY-01: currency mismatch throws on add, subtract, compare and sum', () => {
    const usd = money(1n, 'USD');
    expect(() => add(inr(1n), usd)).toThrow(/CURRENCY_MISMATCH/);
    expect(() => subtract(inr(1n), usd)).toThrow(/CURRENCY_MISMATCH/);
    expect(() => compare(inr(1n), usd)).toThrow(/CURRENCY_MISMATCH/);
    expect(() => sum([usd], 'INR')).toThrow(/CURRENCY_MISMATCH/);
  });

  it('BR-MNY-01: predicates, comparison, min, max, equals, serialisation', () => {
    expect(isZero(zero('INR'))).toBe(true);
    expect(isNegative(inr(-1n))).toBe(true);
    expect(isPositive(inr(1n))).toBe(true);
    expect(isPositive(inr(0n))).toBe(false);
    expect(compare(inr(1n), inr(2n))).toBe(-1);
    expect(compare(inr(2n), inr(2n))).toBe(0);
    expect(compare(inr(3n), inr(2n))).toBe(1);
    expect(min(inr(1n), inr(2n)).amountMinor).toBe(1n);
    expect(max(inr(1n), inr(2n)).amountMinor).toBe(2n);
    expect(equals(inr(1n), inr(1n))).toBe(true);
    expect(equals(inr(1n), money(1n, 'USD'))).toBe(false);
    expect(toMinorString(inr(9007199254740993n))).toBe('9007199254740993');
  });
});

describe('BR-MNY-02 rounding primitive: divideHalfUp is half away from zero', () => {
  it('BR-MNY-02: exact .5 rounds away from zero', () => {
    expect(divideHalfUp(5n, 2n)).toBe(3n);
    expect(divideHalfUp(-5n, 2n)).toBe(-3n);
    expect(divideHalfUp(1n, 2n)).toBe(1n);
    expect(divideHalfUp(-1n, 2n)).toBe(-1n);
    expect(divideHalfUp(25n, 10n)).toBe(3n);
    expect(divideHalfUp(-25n, 10n)).toBe(-3n);
  });

  it('BR-MNY-02: below and above half, and exact quotients', () => {
    expect(divideHalfUp(4n, 10n)).toBe(0n);
    expect(divideHalfUp(6n, 10n)).toBe(1n);
    expect(divideHalfUp(-4n, 10n)).toBe(0n);
    expect(divideHalfUp(-6n, 10n)).toBe(-1n);
    expect(divideHalfUp(10n, 5n)).toBe(2n);
    expect(divideHalfUp(0n, 7n)).toBe(0n);
  });

  it('BR-MNY-02: denominator must be positive', () => {
    expect(() => divideHalfUp(1n, 0n)).toThrow(RangeError);
    expect(() => divideHalfUp(1n, -2n)).toThrow(RangeError);
  });

  it('BR-MNY-02: 18% (1800 bp) of 999 paise = 179.82 -> 180', () => {
    expect(percentOfBasisPoints(inr(999n), 1800n).amountMinor).toBe(180n);
  });

  it('BR-MNY-02: 18% of 25 paise = 4.5 -> 5 (half-up); negative -> -5', () => {
    expect(percentOfBasisPoints(inr(25n), 1800n).amountMinor).toBe(5n);
    expect(percentOfBasisPoints(inr(-25n), 1800n).amountMinor).toBe(-5n);
  });

  it('BR-MNY-02: negative basis points rejected', () => {
    expect(() => percentOfBasisPoints(inr(100n), -1n)).toThrow(RangeError);
  });
});

describe('BR-BIL-07 pro-rata via multiplyRatio', () => {
  it('BR-BIL-07: 30000.00 INR cycle, 10 of 30 days occupied', () => {
    expect(multiplyRatio(inr(3_000_000n), 10n, 30n).amountMinor).toBe(1_000_000n);
  });

  it('BR-BIL-07: rounds half-up to the paisa (1000 paise * 1/3 -> 333; * 2/3 -> 667)', () => {
    expect(multiplyRatio(inr(1000n), 1n, 3n).amountMinor).toBe(333n);
    expect(multiplyRatio(inr(1000n), 2n, 3n).amountMinor).toBe(667n);
  });

  it('BR-BIL-07: negative numerator rejected, zero denominator rejected', () => {
    expect(() => multiplyRatio(inr(1n), -1n, 3n)).toThrow(RangeError);
    expect(() => multiplyRatio(inr(1n), 1n, 0n)).toThrow(RangeError);
  });
});

describe('BR-MNY-03 allocation never loses or creates a paisa', () => {
  it('BR-MNY-03: parts sum exactly to the input', () => {
    const parts = allocateByWeights(inr(100n), [1n, 1n, 1n]);
    expect(parts.map((p) => p.amountMinor)).toEqual([34n, 33n, 33n]);
    expect(sum(parts, 'INR').amountMinor).toBe(100n);
  });

  it('BR-MNY-03: sums exactly across many weight shapes (incl. negative amounts and zero weights)', () => {
    const amounts = [0n, 1n, 7n, 999n, 100_003n, -1n, -999n, -100_003n];
    const weightSets = [[1n], [1n, 2n, 3n], [0n, 5n, 0n, 7n], [3n, 3n, 3n, 3n, 3n, 3n, 3n], [1n, 1000n, 1_000_000n]];
    for (const a of amounts) {
      for (const w of weightSets) {
        const parts = allocateByWeights(inr(a), w);
        expect(parts).toHaveLength(w.length);
        expect(sum(parts, 'INR').amountMinor).toBe(a);
      }
    }
  });

  it('BR-MNY-03: deterministic, ties go to the earliest part', () => {
    const a = allocateByWeights(inr(10n), [1n, 1n, 1n]);
    const b = allocateByWeights(inr(10n), [1n, 1n, 1n]);
    expect(a).toEqual(b);
    expect(a.map((p) => p.amountMinor)).toEqual([4n, 3n, 3n]);
  });

  it('BR-MNY-03: largest remainder wins the extra paisa; zero weight gets nothing', () => {
    // 10 * [1,2,7]/10 exact
    expect(allocateByWeights(inr(10n), [1n, 2n, 7n]).map((p) => p.amountMinor)).toEqual([1n, 2n, 7n]);
    // 5 * [1,1,3]/5 -> 1,1,3 exact; 4 * [1,3,0]/4 exact
    expect(allocateByWeights(inr(5n), [3n, 1n, 0n]).map((p) => p.amountMinor)).toEqual([4n, 1n, 0n]);
    // 2 split by [1,2]: base 0,1 remainders 2,1 -> first gets the extra
    expect(allocateByWeights(inr(2n), [1n, 2n]).map((p) => p.amountMinor)).toEqual([1n, 1n]);
  });

  it('BR-MNY-03: invalid weights rejected', () => {
    expect(() => allocateByWeights(inr(1n), [])).toThrow(RangeError);
    expect(() => allocateByWeights(inr(1n), [-1n, 2n])).toThrow(RangeError);
    expect(() => allocateByWeights(inr(1n), [0n, 0n])).toThrow(RangeError);
  });
});
