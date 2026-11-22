import { describe, expect, it } from 'vitest';
import { formatMinor, parseRupeesToPaise } from './money';

/** BR-MNY-01: money is integer paise; the formatter and parser never use floating point. */
describe('BR-MNY-01 money formatting from integer paise', () => {
  it('BR-MNY-01: formats paise as rupees with Indian grouping and two decimals', () => {
    expect(formatMinor('50000', 'INR')).toBe('₹500.00');
    expect(formatMinor('123456789', 'INR')).toBe('₹12,34,567.89');
    expect(formatMinor('5', 'INR')).toBe('₹0.05');
    expect(formatMinor('0', 'INR')).toBe('₹0.00');
  });

  it('BR-MNY-01: is exact beyond the safe integer range (decimal string input)', () => {
    expect(formatMinor('9007199254740993', 'INR')).toBe('₹9,00,71,99,25,47,409.93');
  });

  it('BR-MNY-01: a non-INR currency is prefixed with its code', () => {
    expect(formatMinor('1050', 'USD')).toBe('USD 10.50');
  });

  it('BR-MNY-01: refuses anything that is not a non-negative integer string', () => {
    expect(() => formatMinor('12.5', 'INR')).toThrow();
    expect(() => formatMinor('-1', 'INR')).toThrow();
    expect(() => formatMinor('abc', 'INR')).toThrow();
  });
});

describe('BR-MNY-01 parsing rupee input into integer paise', () => {
  it('BR-MNY-01: parses rupees with up to two decimals exactly', () => {
    expect(parseRupeesToPaise('500')).toBe('50000');
    expect(parseRupeesToPaise('500.5')).toBe('50050');
    expect(parseRupeesToPaise('0.10')).toBe('10');
    expect(parseRupeesToPaise(' 1,250.75 ')).toBe('125075');
  });

  it('BR-MNY-01: rejects more than two decimals, negatives and empty input', () => {
    expect(parseRupeesToPaise('1.005')).toBeNull();
    expect(parseRupeesToPaise('-3')).toBeNull();
    expect(parseRupeesToPaise('')).toBeNull();
    expect(parseRupeesToPaise('abc')).toBeNull();
  });
});
