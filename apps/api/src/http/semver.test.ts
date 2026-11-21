import { describe, expect, it } from 'vitest';
import { parseSemver, satisfiesMinimum } from './semver';

describe('API-05 semver helper', () => {
  it('API-05: parses MAJOR.MINOR.PATCH and ignores a prerelease suffix', () => {
    expect(parseSemver('1.2.3')).toEqual([1, 2, 3]);
    expect(parseSemver(' 1.2.3 ')).toEqual([1, 2, 3]);
    expect(parseSemver('1.2.3-beta.1')).toEqual([1, 2, 3]);
  });

  it('API-05: rejects malformed versions', () => {
    for (const v of ['', '1', '1.2', '1.2.3.4', 'v1.2.3', '1.2.x', 'abc', '-1.0.0', '1.2.3-', '1234567.0.0']) {
      expect(parseSemver(v), v).toBeNull();
    }
  });

  it('API-05: satisfiesMinimum compares numerically, not lexically', () => {
    expect(satisfiesMinimum([1, 0, 0], [1, 0, 0])).toBe(true);
    expect(satisfiesMinimum([1, 10, 0], [1, 9, 0])).toBe(true);
    expect(satisfiesMinimum([1, 9, 0], [1, 10, 0])).toBe(false);
    expect(satisfiesMinimum([2, 0, 0], [1, 99, 99])).toBe(true);
    expect(satisfiesMinimum([0, 99, 99], [1, 0, 0])).toBe(false);
    expect(satisfiesMinimum([1, 0, 1], [1, 0, 2])).toBe(false);
    expect(satisfiesMinimum([1, 0, 3], [1, 0, 2])).toBe(true);
  });
});
