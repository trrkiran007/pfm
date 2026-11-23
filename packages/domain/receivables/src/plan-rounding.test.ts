import { describe, expect, it } from 'vitest';
import { invoiceTotals, lineTax, roundOffTo } from './invoice-amounts';

/**
 * BR-MNY-02 rounding table for plan lines (the invoice engine of slice 2 is tested separately): tax per line half-up to
 * the paisa at the full rate, the component split (OQ-70), the total as the sum of rounded lines, and the rupee
 * round-off as its own untaxed line, positive and negative.
 */
describe('BR-MNY-02 tax rates 0, 5, 12, 18 and 28 per cent on a line (half-up to the paisa)', () => {
  it.each([
    // [amount paise, rate bp, tax paise]
    [33333n, 0n, 0n],
    [33333n, 500n, 1667n], // 333.33 x 5% = 16.6665 -> 16.67 -> 1667 paise
    [10000n, 1200n, 1200n],
    [10001n, 1200n, 1200n], // 100.01 x 12% = 12.0012 -> 1200
    [10000n, 1800n, 1800n],
    [1001n, 1800n, 180n], // 10.01 x 18% = 1.8018 -> 1.80
    [10000n, 2800n, 2800n],
    [1n, 2800n, 0n], // 0.01 x 28% = 0.0028 -> 0
    [4n, 1250n, 1n], // 0.04 x 12.5% = 0.005 -> half-up 0.01
  ])('BR-MNY-02: %s paise at %s bp gives %s paise of tax', (amount, rate, tax) => {
    expect(lineTax(amount, rate).taxMinor).toBe(tax);
  });

  it('BR-MNY-02 / OQ-70: the component split is CGST = floor(tax / 2) and SGST = the remainder; an odd paisa goes to SGST', () => {
    expect(lineTax(10100n, 1000n)).toEqual({ taxMinor: 1010n, cgstMinor: 505n, sgstMinor: 505n });
    expect(lineTax(1001n, 1800n)).toEqual({ taxMinor: 180n, cgstMinor: 90n, sgstMinor: 90n });
    expect(lineTax(1010n, 1000n)).toEqual({ taxMinor: 101n, cgstMinor: 50n, sgstMinor: 51n });
  });
});

describe('BR-MNY-02 total = sum of rounded lines, not the tax of the subtotal', () => {
  it('BR-MNY-02: two lines of 333 paise at 5% each round to 17 paise; the total tax is 34, not the pooled 33', () => {
    const r = invoiceTotals(
      [
        { amountMinor: 333n, taxRateBp: 500n },
        { amountMinor: 333n, taxRateBp: 500n },
      ],
      false,
    );
    expect(r.ok && r.value.taxMinor).toBe(34n);
    expect(r.ok && r.value.totalMinor).toBe(666n + 34n);
  });

  it('BR-MNY-02: a line at 0 per cent contributes its amount and no tax', () => {
    const r = invoiceTotals(
      [
        { amountMinor: 50000n, taxRateBp: 0n },
        { amountMinor: 1000n, taxRateBp: 1800n },
      ],
      false,
    );
    expect(r.ok && r.value.taxMinor).toBe(180n);
    expect(r.ok && r.value.subtotalMinor).toBe(51000n);
  });
});

describe('BR-MNY-02 rupee round-off is its own untaxed line, positive or negative, half-up', () => {
  it.each([
    [1049n, -49n], // 10.49 -> 10.00
    [1050n, 50n], // 10.50 -> 11.00 (half-up)
    [1000n, 0n], // already whole
    [1051n, 49n], // 10.51 -> 11.00
  ])('BR-MNY-02: payable %s paise rounds with a round-off of %s paise', (amount, expected) => {
    expect(roundOffTo(amount, true)).toBe(expected);
  });

  it('BR-MNY-02: with round-off disabled no round-off line exists (zero)', () => {
    expect(roundOffTo(1049n, false)).toBe(0n);
  });

  it('BR-MNY-02: the round-off line is added after tax and carries no tax of its own', () => {
    // Subtotal 1049 paise; tax 49 x 18% = 8.82 -> 9 paise; payable 1058 paise rounds half-up to 1100 (+42).
    const r = invoiceTotals(
      [
        { amountMinor: 1000n, taxRateBp: 0n },
        { amountMinor: 49n, taxRateBp: 1800n },
      ],
      true,
    );
    expect(r.ok && r.value.taxMinor).toBe(9n);
    expect(r.ok && r.value.roundOffMinor).toBe(42n);
    expect(r.ok && r.value.totalMinor).toBe(1100n);
  });
});
