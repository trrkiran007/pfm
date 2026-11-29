import { describe, expect, it } from 'vitest';
import {
  CONVENIENCE_FEE_METHODS,
  DEFAULT_CONVENIENCE_FEES,
  MAX_CONVENIENCE_FEE_BP,
  convenienceFeeOf,
  mergeConvenienceFees,
  orderWithConvenienceFee,
  payerBearsAnyFee,
  type ConvenienceFeeRule,
  type ConvenienceFees,
} from './convenience-fee';

/**
 * I5 slice 9 domain (PAY-09, OQ-08, BR-MNY-01, BR-MNY-02, Q-12): the convenience fee of an online payment, per property and per
 * online payment method, either absorbed by the property (the default: nothing changes) or passed to the payer as a fixed amount
 * and/or a percentage of the amount paid. Integer paise only (bigint), the percentage in basis points rounded half-up to the
 * paisa. OQ-08: the order amount is the payer's chosen amount plus the payer-borne fee, recorded as its own line; the fee is never
 * allocated and never becomes advance (the application keeps it on the payment). No tax is computed on the fee: OQ-08 leaves the
 * tax treatment open, so that point is stopped and reported. Synthetic values only.
 */
const payer = (fixedMinor: bigint, percentBp: number): ConvenienceFeeRule => ({
  bearer: 'payer',
  fixedMinor,
  percentBp,
});
const MAX = 9_007_199_254_740_991n;

describe('PAY-09 convenience fee amount', () => {
  it('PAY-09: an absorbed rule charges the payer nothing, whatever its figures', () => {
    const r = convenienceFeeOf(100_000n, { bearer: 'property', fixedMinor: 500n, percentBp: 200 });
    expect(r.ok && r.value).toBe(0n);
  });

  it('PAY-09: the default of every method is absorbed with no figures', () => {
    expect([...CONVENIENCE_FEE_METHODS]).toEqual(['upi', 'card', 'netbanking', 'wallet']);
    for (const m of CONVENIENCE_FEE_METHODS)
      expect(DEFAULT_CONVENIENCE_FEES[m]).toEqual({ bearer: 'property', fixedMinor: 0n, percentBp: 0 });
    expect(payerBearsAnyFee(DEFAULT_CONVENIENCE_FEES)).toBe(false);
  });

  it('PAY-09: a fixed fee alone is that amount', () => {
    const r = convenienceFeeOf(123_456n, payer(1_000n, 0));
    expect(r.ok && r.value).toBe(1_000n);
  });

  it('PAY-09 / BR-MNY-02: a percentage alone is rounded half-up to the paisa', () => {
    // 1.5% of 333 paise = 4.995 -> 5; 1.5% of 330 = 4.95 -> 5; 1.5% of 329 = 4.935 -> 5; 1.5% of 323 = 4.845 -> 5
    expect(convenienceFeeOf(333n, payer(0n, 150))).toEqual({ ok: true, value: 5n });
    // 2% of 25 paise = 0.5 -> 1 (exactly half rounds up)
    expect(convenienceFeeOf(25n, payer(0n, 200))).toEqual({ ok: true, value: 1n });
    // 2% of 24 paise = 0.48 -> 0
    expect(convenienceFeeOf(24n, payer(0n, 200))).toEqual({ ok: true, value: 0n });
    // 2% of 74 paise = 1.48 -> 1; of 75 = 1.5 -> 2
    expect(convenienceFeeOf(74n, payer(0n, 200))).toEqual({ ok: true, value: 1n });
    expect(convenienceFeeOf(75n, payer(0n, 200))).toEqual({ ok: true, value: 2n });
    // 0.01% (1 bp) of 4,999 paise = 0.4999 -> 0; of 5,000 = 0.5 -> 1
    expect(convenienceFeeOf(4_999n, payer(0n, 1))).toEqual({ ok: true, value: 0n });
    expect(convenienceFeeOf(5_000n, payer(0n, 1))).toEqual({ ok: true, value: 1n });
  });

  it('PAY-09 / BR-MNY-02: a fixed amount and a percentage add, the percentage rounded on its own', () => {
    // 1.18% of 1,00,000 paise = 1,180; plus 300 fixed
    expect(convenienceFeeOf(100_000n, payer(300n, 118))).toEqual({ ok: true, value: 1_480n });
    // 2.5% of 1,001 paise = 25.025 -> 25; plus 1
    expect(convenienceFeeOf(1_001n, payer(1n, 250))).toEqual({ ok: true, value: 26n });
  });

  it('PAY-09: a payer rule with zero figures charges zero', () => {
    expect(convenienceFeeOf(100_000n, payer(0n, 0))).toEqual({ ok: true, value: 0n });
  });

  it('PAY-09 / BR-MNY-01: large amounts in bigint range compute exactly (no float)', () => {
    // 1 bp of 9,000,000,000,000,000 paise = 900,000,000,000 exactly; the total stays under 2^53-1
    expect(convenienceFeeOf(9_000_000_000_000_000n, payer(0n, 1))).toEqual({ ok: true, value: 900_000_000_000n });
    // 10% of 8,000,000,000,000,005 paise = 800,000,000,000,000.5 -> 800,000,000,000,001 (half-up at the top of the range)
    expect(convenienceFeeOf(8_000_000_000_000_005n, payer(0n, 1_000))).toEqual({
      ok: true,
      value: 800_000_000_000_001n,
    });
  });

  it('PAY-09 / BR-MNY-01: an amount plus fee beyond 2^53-1 paise is refused AMOUNT_OUT_OF_RANGE', () => {
    const r = convenienceFeeOf(MAX, payer(1n, 0));
    expect(!r.ok && r.error.code).toBe('AMOUNT_OUT_OF_RANGE');
  });

  it('PAY-09: the amount must be positive paise as a bigint', () => {
    const zero = convenienceFeeOf(0n, payer(1n, 0));
    expect(!zero.ok && zero.error.code).toBe('VALIDATION_FAILED');
    expect(() => convenienceFeeOf(100 as unknown as bigint, payer(1n, 0))).toThrow(TypeError);
  });
});

describe('PAY-09 / OQ-08 order amount with the fee as its own line', () => {
  const fees: ConvenienceFees = { ...DEFAULT_CONVENIENCE_FEES, card: payer(0n, 200), upi: payer(500n, 0) };

  it('OQ-08: the order is the chosen amount plus the payer-borne fee of the chosen method', () => {
    const r = orderWithConvenienceFee(50_000n, fees, 'card');
    expect(r).toEqual({
      ok: true,
      value: { amountMinor: 50_000n, convenienceFeeMinor: 1_000n, orderAmountMinor: 51_000n, method: 'card' },
    });
    const u = orderWithConvenienceFee(50_000n, fees, 'upi');
    expect(u.ok && u.value.orderAmountMinor).toBe(50_500n);
  });

  it('PAY-09: an absorbed method orders the chosen amount exactly', () => {
    const r = orderWithConvenienceFee(50_000n, fees, 'netbanking');
    expect(r.ok && r.value).toEqual({
      amountMinor: 50_000n,
      convenienceFeeMinor: 0n,
      orderAmountMinor: 50_000n,
      method: 'netbanking',
    });
  });

  it('PAY-09: with every method absorbed no method is needed and nothing is added', () => {
    const r = orderWithConvenienceFee(50_000n, DEFAULT_CONVENIENCE_FEES, null);
    expect(r.ok && r.value).toEqual({
      amountMinor: 50_000n,
      convenienceFeeMinor: 0n,
      orderAmountMinor: 50_000n,
      method: null,
    });
  });

  it('PAY-09: when any method passes a fee to the payer, the method must be named', () => {
    const r = orderWithConvenienceFee(50_000n, fees, null);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details).toEqual([expect.objectContaining({ field: 'method' })]);
  });

  it('PAY-09: an unknown method is refused', () => {
    const r = orderWithConvenienceFee(50_000n, fees, 'emi' as never);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });
});

describe('PAY-09 convenience fee settings', () => {
  it('PAY-09: a patch replaces only the methods it names; the result is validated whole', () => {
    const r = mergeConvenienceFees(DEFAULT_CONVENIENCE_FEES, {
      card: { bearer: 'payer', fixedMinor: 0n, percentBp: 150 },
    });
    expect(r.ok && r.value.card).toEqual({ bearer: 'payer', fixedMinor: 0n, percentBp: 150 });
    expect(r.ok && r.value.upi).toEqual(DEFAULT_CONVENIENCE_FEES.upi);
    expect(r.ok && payerBearsAnyFee(r.value)).toBe(true);
  });

  it.each([
    ['an unknown method', { emi: { bearer: 'payer', fixedMinor: 0n, percentBp: 1 } }, 'emi'],
    ['an unknown bearer', { card: { bearer: 'bank', fixedMinor: 0n, percentBp: 1 } }, 'card.bearer'],
    ['a negative fixed amount', { card: { bearer: 'payer', fixedMinor: -1n, percentBp: 0 } }, 'card.fixedMinor'],
    ['a number fixed amount', { card: { bearer: 'payer', fixedMinor: 5, percentBp: 0 } }, 'card.fixedMinor'],
    ['a fraction of a basis point', { card: { bearer: 'payer', fixedMinor: 0n, percentBp: 1.5 } }, 'card.percentBp'],
    [
      'a percentage over 100%',
      { card: { bearer: 'payer', fixedMinor: 0n, percentBp: MAX_CONVENIENCE_FEE_BP + 1 } },
      'card.percentBp',
    ],
    [
      'a fixed amount over 2^53-1',
      { card: { bearer: 'payer', fixedMinor: MAX + 1n, percentBp: 0 } },
      'card.fixedMinor',
    ],
    ['a missing field', { card: { bearer: 'payer', fixedMinor: 0n } }, 'card.percentBp'],
    ['a rule that is not an object', { card: 'free' }, 'card'],
  ])('PAY-09: %s is refused VALIDATION_FAILED naming the field', (_label, patch, field) => {
    const r = mergeConvenienceFees(DEFAULT_CONVENIENCE_FEES, patch as never);
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    expect(!r.ok && r.error.details).toEqual([expect.objectContaining({ field })]);
  });

  it('PAY-09: the extremes are accepted (100% and zero)', () => {
    const r = mergeConvenienceFees(DEFAULT_CONVENIENCE_FEES, {
      wallet: { bearer: 'payer', fixedMinor: 0n, percentBp: MAX_CONVENIENCE_FEE_BP },
    });
    expect(r.ok).toBe(true);
  });
});
