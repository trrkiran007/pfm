import { describe, expect, it } from 'vitest';
import { bookingCharge } from './booking-charge';
import { invoiceTotals, MAX_MONEY_PAISE } from './invoice-amounts';

/**
 * I6 slice 1 domain (AMN-04, BKG-02, BR-MNY-01, BR-MNY-02, OQ-208, OQ-11): the charge of a booking as the booking invoice
 * will carry it. The fee is a line taxed at the charge head's rate, the deposit an untaxed line (rate 0), the round-off a
 * separate untaxed amount, and the total the sum of the rounded lines. It is computed by invoiceTotals, the one
 * definition of BR-MNY-02, so the quote and the invoice cannot differ.
 */
describe('BR-MNY-02 the charge of a booking: fee taxed, deposit untaxed, round-off its own line', () => {
  it('BR-MNY-02: a fee at 18% and a deposit: tax on the fee only, total = fee + tax + deposit', () => {
    const r = bookingCharge({ feeMinor: 150_000n, depositMinor: 500_000n, taxRateBp: 1800n, roundOffEnabled: false });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.fee).toEqual({
      amountMinor: 150_000n,
      taxRateBp: 1800n,
      taxMinor: 27_000n,
      cgstMinor: 13_500n,
      sgstMinor: 13_500n,
    });
    expect(r.value.deposit).toEqual({
      amountMinor: 500_000n,
      taxRateBp: 0n,
      taxMinor: 0n,
      cgstMinor: 0n,
      sgstMinor: 0n,
    });
    expect(r.value.subtotalMinor).toBe(650_000n);
    expect(r.value.taxMinor).toBe(27_000n);
    expect(r.value.roundOffMinor).toBe(0n);
    expect(r.value.totalMinor).toBe(677_000n);
  });

  it('OQ-11: a zero fee is no line and no tax; a deposit-only charge is the deposit, untaxed', () => {
    const r = bookingCharge({ feeMinor: 0n, depositMinor: 250_000n, taxRateBp: 1800n, roundOffEnabled: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.fee).toBeNull();
    expect(r.value.deposit?.amountMinor).toBe(250_000n);
    expect(r.value.taxMinor).toBe(0n);
    expect(r.value.roundOffMinor).toBe(0n);
    expect(r.value.totalMinor).toBe(250_000n);
  });

  it('AMN-04: a fee without a deposit has no deposit line', () => {
    const r = bookingCharge({ feeMinor: 10_000n, depositMinor: 0n, taxRateBp: 1800n, roundOffEnabled: false });
    expect(r.ok && r.value.deposit).toBeNull();
    expect(r.ok && r.value.totalMinor).toBe(11_800n);
  });

  it('AMN-04: a free booking (no fee, no deposit) is a zero charge with no lines, never an error', () => {
    const r = bookingCharge({ feeMinor: 0n, depositMinor: 0n, taxRateBp: 1800n, roundOffEnabled: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({
      fee: null,
      deposit: null,
      subtotalMinor: 0n,
      taxMinor: 0n,
      roundOffMinor: 0n,
      totalMinor: 0n,
    });
  });

  it.each([
    // fee (paise), rate (bp), expected tax (paise): the half paisa rounds up, below it rounds down
    [25n, 1000n, 3n],
    [5n, 1000n, 1n],
    [4n, 1000n, 0n],
    [3n, 1800n, 1n],
    [1n, 1800n, 0n],
    [100n, 1234n, 12n],
  ])('BR-MNY-02: a fee of %s paise at %s bp is taxed %s paise (half-up to the paisa)', (fee, rate, tax) => {
    const r = bookingCharge({ feeMinor: fee, depositMinor: 0n, taxRateBp: rate, roundOffEnabled: false });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.fee?.taxMinor).toBe(tax);
  });

  it('BR-MNY-02: round-off is positive when the payable amount is half a rupee or more above a rupee (+50)', () => {
    // An untaxed fee of 1,045.00 and a deposit of 0.50: payable 1,045.50 -> 1,046, round-off +50 paise.
    const r = bookingCharge({ feeMinor: 104_500n, depositMinor: 50n, taxRateBp: 0n, roundOffEnabled: true });
    expect(r.ok && r.value.roundOffMinor).toBe(50n);
    expect(r.ok && r.value.totalMinor).toBe(104_600n);
  });

  it('BR-MNY-02: round-off is negative below half a rupee (-40), and the deposit is inside the rounded amount', () => {
    // fee 1,000.00 at 18% = 1,180.00; deposit 0.40: payable 1,180.40 -> 1,180, round-off -40 paise.
    const r = bookingCharge({ feeMinor: 100_000n, depositMinor: 40n, taxRateBp: 1800n, roundOffEnabled: true });
    expect(r.ok && r.value.roundOffMinor).toBe(-40n);
    expect(r.ok && r.value.totalMinor).toBe(118_000n);
  });

  it('BR-MNY-02: round-off off gives zero whatever the paise', () => {
    const r = bookingCharge({ feeMinor: 100_001n, depositMinor: 0n, taxRateBp: 1800n, roundOffEnabled: false });
    expect(r.ok && r.value.roundOffMinor).toBe(0n);
    // 100_001 x 0.18 = 18_000.18 -> 18_000.
    expect(r.ok && r.value.totalMinor).toBe(118_001n);
  });

  it('BR-MNY-01: large values stay exact in bigint up to 2^53-1 paise; beyond it is AMOUNT_OUT_OF_RANGE', () => {
    const big = 4_000_000_000_000_000n;
    const r = bookingCharge({ feeMinor: big, depositMinor: 1_000_000_000n, taxRateBp: 1800n, roundOffEnabled: false });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.taxMinor).toBe(720_000_000_000_000n);
      expect(r.value.totalMinor).toBe(4_720_001_000_000_000n);
    }
    const over = bookingCharge({
      feeMinor: MAX_MONEY_PAISE,
      depositMinor: 0n,
      taxRateBp: 1800n,
      roundOffEnabled: false,
    });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error.code).toBe('AMOUNT_OUT_OF_RANGE');
  });

  it('BR-MNY-01: money is bigint; a negative fee or deposit and a rate outside 0 to 10000 bp are refused', () => {
    expect(() =>
      bookingCharge({ feeMinor: 100 as unknown as bigint, depositMinor: 0n, taxRateBp: 1800n, roundOffEnabled: false }),
    ).toThrow(TypeError);
    for (const input of [
      { feeMinor: -1n, depositMinor: 0n, taxRateBp: 1800n },
      { feeMinor: 0n, depositMinor: -1n, taxRateBp: 1800n },
      { feeMinor: 100n, depositMinor: 0n, taxRateBp: -1n },
      { feeMinor: 100n, depositMinor: 0n, taxRateBp: 10_001n },
    ]) {
      const r = bookingCharge({ ...input, roundOffEnabled: false });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('BR-MNY-02: a charge that round-off takes to zero is refused as an invoice would be (OQ-72)', () => {
    const r = bookingCharge({ feeMinor: 10n, depositMinor: 0n, taxRateBp: 0n, roundOffEnabled: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('OQ-208 the booking charge equals the invoice totals of the same lines (one definition of BR-MNY-02)', () => {
  const cases: [bigint, bigint, bigint, boolean][] = [
    [150_000n, 500_000n, 1800n, false],
    [150_000n, 500_000n, 1800n, true],
    [3n, 3n, 1800n, false],
    [25n, 0n, 1000n, false],
    [123_456n, 789n, 1234n, true],
    [99_999n, 0n, 500n, true],
    [1n, 49n, 2800n, true],
    [0n, 12_345n, 1800n, true],
    [7_777_777n, 1_000_000_000n, 1800n, true],
  ];
  it.each(cases)(
    'OQ-208: fee %s, deposit %s, %s bp, round-off %s: tax, round-off and total equal invoiceTotals',
    (fee, deposit, rate, roundOff) => {
      const r = bookingCharge({ feeMinor: fee, depositMinor: deposit, taxRateBp: rate, roundOffEnabled: roundOff });
      const lines = [
        ...(fee > 0n ? [{ amountMinor: fee, taxRateBp: rate }] : []),
        ...(deposit > 0n ? [{ amountMinor: deposit, taxRateBp: 0n }] : []),
      ];
      const inv = invoiceTotals(lines, roundOff);
      expect(r.ok).toBe(true);
      expect(inv.ok).toBe(true);
      if (!r.ok || !inv.ok) return;
      expect(r.value.subtotalMinor).toBe(inv.value.subtotalMinor);
      expect(r.value.taxMinor).toBe(inv.value.taxMinor);
      expect(r.value.roundOffMinor).toBe(inv.value.roundOffMinor);
      expect(r.value.totalMinor).toBe(inv.value.totalMinor);
      expect([r.value.fee, r.value.deposit].filter((l) => l !== null)).toEqual(inv.value.lines);
    },
  );
});
