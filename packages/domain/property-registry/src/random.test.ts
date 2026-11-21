import { describe, expect, it } from 'vitest';
import { mulberry32, shuffle } from './random';

describe('BR-PRK-06 seeded PRNG', () => {
  it('BR-PRK-06: the same seed yields the same sequence', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const seqA = Array.from({ length: 20 }, () => a());
    const seqB = Array.from({ length: 20 }, () => b());
    expect(seqA).toEqual(seqB);
  });

  it('BR-PRK-06: different seeds yield different sequences', () => {
    const a = mulberry32(1);
    const b = mulberry32(2);
    expect(Array.from({ length: 5 }, () => a())).not.toEqual(Array.from({ length: 5 }, () => b()));
  });

  it('BR-PRK-06: values are in [0, 1)', () => {
    const r = mulberry32(7);
    for (let i = 0; i < 1000; i++) {
      const v = r();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('BR-PRK-06: shuffle is a permutation and is reproducible', () => {
    const input = ['a', 'b', 'c', 'd', 'e', 'f'];
    const s1 = shuffle(input, mulberry32(9));
    const s2 = shuffle(input, mulberry32(9));
    expect(s1).toEqual(s2);
    expect([...s1].sort()).toEqual([...input].sort());
    expect(input).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });
});
