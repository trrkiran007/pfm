import { describe, expect, it } from 'vitest';
import { localDateInZone, parseLocalDate } from '@propsquare/shared-kernel';
import {
  dueDateFor,
  invoiceTotals,
  lineAmountForArea,
  lineTax,
  previousBalanceSummary,
  roundOffTo,
} from './invoice-amounts';

/** BR-MNY-02: tax per line rounded half-up to the paisa; the total is the sum of the rounded lines. */
describe('BR-MNY-02 tax per line, half-up to the paisa (rounding table)', () => {
  // amount (paise), rate (basis points), expected tax (paise)
  const table: [bigint, bigint, bigint][] = [
    [1n, 1800n, 0n], // 0.01 at 18%  = 0.0018 -> 0
    [3n, 1800n, 1n], // 0.03 at 18%  = 0.0054 -> 0.01 (0.54 paise rounds up)
    [25n, 1000n, 3n], // 25 paise at 10%: 25 x 1000 / 10000 = 2.5 paise -> 3 (half-up)
    [5n, 1000n, 1n], // exactly half a paisa rounds up
    [4n, 1000n, 0n], // 0.4 paise rounds down
    [10000n, 1800n, 1800n], // 100.00 at 18% exact
    [100n, 1234n, 12n], // 12.34% of 1.00: 12.34 -> 12
    [1000n, 1250n, 125n], // 12.5% exact
  ];
  it.each(table)('BR-MNY-02: %s paise at %s bp gives %s paise of tax', (amount, rate, expected) => {
    expect(lineTax(amount, rate).taxMinor).toBe(expected);
  });

  it('BR-MNY-02: the component split is CGST = floor(tax / 2) and SGST = the remainder (OQ-70)', () => {
    expect(lineTax(1000n, 1800n)).toEqual({ taxMinor: 180n, cgstMinor: 90n, sgstMinor: 90n });
    // 181 paise of tax: CGST takes 90, SGST the remaining 91.
    expect(lineTax(1005n, 1800n)).toEqual({ taxMinor: 181n, cgstMinor: 90n, sgstMinor: 91n });
    expect(lineTax(0n, 1800n)).toEqual({ taxMinor: 0n, cgstMinor: 0n, sgstMinor: 0n });
  });

  it('BR-MNY-01: money is bigint; a JavaScript number is refused, never rounded silently', () => {
    expect(() => lineTax(100 as unknown as bigint, 1800n)).toThrow(TypeError);
  });
});

describe('BR-MNY-02 totals: total = sum of the rounded lines; round-off is its own untaxed line', () => {
  it('BR-MNY-02: the total is the sum of rounded line taxes, not the tax of the sum', () => {
    // Two lines of 0.03 at 18%: each taxes 0.0054 -> 0.01, so the total tax is 0.02, not round(0.0108) = 0.01.
    const t = invoiceTotals(
      [
        { amountMinor: 3n, taxRateBp: 1800n },
        { amountMinor: 3n, taxRateBp: 1800n },
      ],
      false,
    );
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    expect(t.value.taxMinor).toBe(2n);
    expect(t.value.subtotalMinor).toBe(6n);
    expect(t.value.totalMinor).toBe(8n);
    expect(t.value.roundOffMinor).toBe(0n);
  });

  it('BR-MNY-02: round-off is off by default and adds no line', () => {
    expect(roundOffTo(123_440n, false)).toBe(0n);
  });

  it('BR-MNY-02: round-off rounds the payable amount to the nearest rupee, down (-40 paise)', () => {
    // 1,234.40 rounds to 1,234: the round-off is -40 paise.
    expect(roundOffTo(123_440n, true)).toBe(-40n);
  });

  it('BR-MNY-02: round-off rounds half-up, up (+50 paise at 1,234.50)', () => {
    expect(roundOffTo(123_450n, true)).toBe(50n);
  });

  it('BR-MNY-02: an exact rupee needs no round-off and gets no line', () => {
    expect(roundOffTo(123_400n, true)).toBe(0n);
  });

  it('BR-MNY-02: the round-off line is untaxed and included in the total', () => {
    const t = invoiceTotals([{ amountMinor: 100_000n, taxRateBp: 1800n }], true);
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    // 1,000.00 + 180.00 tax = 1,180.00, already a rupee: no round-off.
    expect(t.value.roundOffMinor).toBe(0n);
    expect(t.value.totalMinor).toBe(118_000n);

    const withCents = invoiceTotals([{ amountMinor: 100_050n, taxRateBp: 0n }], true);
    expect(withCents.ok).toBe(true);
    if (!withCents.ok) return;
    // 1,000.50 rounds half-up to 1,001: the round-off is +50 paise and carries no tax.
    expect(withCents.value.roundOffMinor).toBe(50n);
    expect(withCents.value.totalMinor).toBe(100_100n);
    expect(withCents.value.totalMinor).toBe(
      withCents.value.subtotalMinor + withCents.value.taxMinor + withCents.value.roundOffMinor,
    );
  });

  it('BR-MNY-02: a zero or negative total is refused (OQ-72: never issue a zero-total invoice)', () => {
    const zero = invoiceTotals([{ amountMinor: 0n, taxRateBp: 0n }], false);
    expect(zero.ok).toBe(false);
    const negative = invoiceTotals([{ amountMinor: -5n, taxRateBp: 0n }], false);
    expect(negative.ok).toBe(false);
    const none = invoiceTotals([], false);
    expect(none.ok).toBe(false);
  });

  it('BR-MNY-02: each computed line carries its own tax and split', () => {
    const t = invoiceTotals([{ amountMinor: 1000n, taxRateBp: 1800n }], false);
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    expect(t.value.lines).toEqual([
      { amountMinor: 1000n, taxRateBp: 1800n, taxMinor: 180n, cgstMinor: 90n, sgstMinor: 90n },
    ]);
  });
});

describe('BR-MNY-01 / BIL-07 line amounts from area (fee plans, pure)', () => {
  it('BR-MNY-01: amount = divideHalfUp(rate x area in hundredths, 100)', () => {
    // 2.50 per sqft (250 paise) on 1,234.56 sqft (123456 hundredths) = 3,086.40 -> 308,640 paise.
    const r = lineAmountForArea({ ratePerUnitMinor: 250n, areaX100: 123_456n, areaUom: 'sqft', rateUom: 'sqft' });
    expect(r).toEqual({ ok: true, value: 308_640n });
  });

  it('BR-MNY-02: the area product is rounded half-up to the paisa', () => {
    // 1 paise per sqft on 0.50 sqft (50 hundredths) = 0.5 paise -> 1 paisa.
    const r = lineAmountForArea({ ratePerUnitMinor: 1n, areaX100: 50n, areaUom: 'sqft', rateUom: 'sqft' });
    expect(r).toEqual({ ok: true, value: 1n });
  });

  it('BIL-02: a missing area is an exception, never a zero charge', () => {
    const r = lineAmountForArea({ ratePerUnitMinor: 250n, areaX100: null, areaUom: null, rateUom: 'sqft' });
    expect(r.ok).toBe(false);
  });

  it('BIL-02: an area in another unit of measure than the rate is an exception', () => {
    const r = lineAmountForArea({ ratePerUnitMinor: 250n, areaX100: 100n, areaUom: 'sqm', rateUom: 'sqft' });
    expect(r.ok).toBe(false);
  });
});

describe('BR-MNY-06 due date in the property timezone', () => {
  it('BR-MNY-06: the issue day is the property-local day, not the UTC day', () => {
    // 19:00 UTC on 22 November is 00:30 IST on 23 November in Asia/Kolkata.
    const instant = new Date('2026-11-22T19:00:00Z');
    expect(localDateInZone(instant, 'Asia/Kolkata')).toBe('2026-11-23');
    expect(localDateInZone(instant, 'UTC')).toBe('2026-11-22');
  });

  it('BIL-04 / OQ-81: due = issue + offset days, across a month end', () => {
    expect(dueDateFor(parseLocalDate('2026-11-23'), 15)).toBe('2026-12-08');
    expect(dueDateFor(parseLocalDate('2026-01-20'), 15)).toBe('2026-02-04');
    expect(dueDateFor(parseLocalDate('2028-02-20'), 15)).toBe('2028-03-06'); // leap year
  });
});

describe('BR-MNY-04 previous balance is shown apart and never added to the invoice total', () => {
  it('BR-MNY-04: the invoice total ignores the previous balance; the account due adds them only in the summary', () => {
    const totals = invoiceTotals([{ amountMinor: 100_000n, taxRateBp: 0n }], false);
    expect(totals.ok).toBe(true);
    if (!totals.ok) return;
    const summary = previousBalanceSummary(totals.value, 50_000n);
    expect(summary.invoiceTotalMinor).toBe(100_000n);
    expect(summary.previousBalanceMinor).toBe(50_000n);
    expect(summary.accountDueMinor).toBe(150_000n);
  });

  it('BR-MNY-04: a negative previous balance is refused (dues are never negative)', () => {
    const totals = invoiceTotals([{ amountMinor: 100n, taxRateBp: 0n }], false);
    if (!totals.ok) throw new Error('setup');
    expect(() => previousBalanceSummary(totals.value, -1n)).toThrow(RangeError);
  });
});

/** BR-MNY-01: no amount, total or balance may exceed 2^53-1 paise (the largest value JSON states exactly, CLAUDE.md s.8). */
describe('BR-MNY-01 the largest money value is 2^53-1 paise; beyond it is AMOUNT_OUT_OF_RANGE', () => {
  const MAX = 9_007_199_254_740_991n;

  it('BR-MNY-01: a total of exactly 2^53-1 paise is accepted', () => {
    const r = invoiceTotals([{ amountMinor: MAX, taxRateBp: 0n }], false);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.totalMinor).toBe(MAX);
  });

  it('BR-MNY-01: a subtotal that makes the total exceed 2^53-1 is AMOUNT_OUT_OF_RANGE', () => {
    const r = invoiceTotals(
      [
        { amountMinor: MAX, taxRateBp: 0n },
        { amountMinor: 1n, taxRateBp: 0n },
      ],
      false,
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('AMOUNT_OUT_OF_RANGE');
  });

  it('BR-MNY-01: tax that makes the total exceed 2^53-1 is AMOUNT_OUT_OF_RANGE', () => {
    const r = invoiceTotals([{ amountMinor: MAX - 100n, taxRateBp: 10_000n }], false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('AMOUNT_OUT_OF_RANGE');
  });

  it('BR-MNY-01: a line beyond 2^53-1 paise is AMOUNT_OUT_OF_RANGE', () => {
    const r = invoiceTotals([{ amountMinor: MAX + 1n, taxRateBp: 0n }], false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('AMOUNT_OUT_OF_RANGE');
  });
});
