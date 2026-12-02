import { describe, expect, it } from 'vitest';
import { bookingRefundCredit } from './index';

/**
 * I6 slice 5 (OQ-210, BR-BIL-08, BR-BKG-05, OQ-217, BR-MNY-04): the credit a booking refund gives against its booking invoice. The
 * invoice is never cancelled (BR-BIL-08); the refund becomes a `booking_refund` lot of at most the invoice total; while the invoice
 * still has an open balance (unpaid, partly paid, or reopened by a reversed payment) the lot is applied to it first, so only money
 * the invoice actually received becomes free credit (the cap). Pure; bigint paise.
 */
const credit = (refund: bigint, total: bigint, paid: bigint) => {
  const r = bookingRefundCredit({ refundMinor: refund, invoiceTotalMinor: total, invoicePaidMinor: paid });
  if (!r.ok) throw new Error(r.error.code);
  return [r.value.creditedMinor, r.value.appliedMinor, r.value.freeMinor];
};

describe('OQ-210 the refund credit of a paid booking invoice', () => {
  it('BR-BKG-05 / OQ-210: a paid invoice: the whole refund is free credit (credited = requested, nothing applied)', () => {
    expect(credit(588_500n, 677_000n, 677_000n)).toEqual([588_500n, 0n, 588_500n]);
    expect(credit(677_000n, 677_000n, 677_000n)).toEqual([677_000n, 0n, 677_000n]);
  });

  it('OQ-210: the lot never exceeds the invoice total', () => {
    expect(credit(700_000n, 677_000n, 677_000n)).toEqual([677_000n, 0n, 677_000n]);
  });
});

describe('OQ-210 / OQ-217 the cap: only money the invoice received becomes free credit', () => {
  it('OQ-217: a reversed payment reopened the invoice: a full refund settles it and gives no free credit', () => {
    expect(credit(677_000n, 677_000n, 0n)).toEqual([677_000n, 677_000n, 0n]);
  });

  it('OQ-210: an unpaid invoice (add to invoice): a partial refund is applied to it; the rest stays due', () => {
    expect(credit(500_000n, 677_000n, 0n)).toEqual([500_000n, 500_000n, 0n]);
  });

  it('OQ-210: a partly paid invoice: the open balance is settled first, the rest of the refund (at most what was received) is free', () => {
    expect(credit(677_000n, 677_000n, 400_000n)).toEqual([677_000n, 277_000n, 400_000n]);
    expect(credit(300_000n, 677_000n, 400_000n)).toEqual([300_000n, 277_000n, 23_000n]);
    expect(credit(200_000n, 677_000n, 400_000n)).toEqual([200_000n, 200_000n, 0n]);
  });

  it('OQ-210: the free part never exceeds what the invoice received, over a grid of cases', () => {
    for (const total of [1n, 99n, 677_000n])
      for (const paid of [0n, 1n, total / 2n, total])
        for (const refund of [0n, 1n, total / 3n, total, total + 5n]) {
          const r = bookingRefundCredit({ refundMinor: refund, invoiceTotalMinor: total, invoicePaidMinor: paid });
          expect(r.ok).toBe(true);
          if (!r.ok) continue;
          const { creditedMinor, appliedMinor, freeMinor } = r.value;
          expect(freeMinor <= paid).toBe(true);
          expect(creditedMinor <= refund && creditedMinor <= total).toBe(true);
          expect(appliedMinor <= total - paid).toBe(true);
          expect(appliedMinor + freeMinor).toBe(creditedMinor);
        }
  });
});

describe('BR-MNY-01 inputs', () => {
  it('OQ-210: a negative amount, or paid above the total, is refused', () => {
    for (const input of [
      { refundMinor: -1n, invoiceTotalMinor: 10n, invoicePaidMinor: 0n },
      { refundMinor: 1n, invoiceTotalMinor: -10n, invoicePaidMinor: 0n },
      { refundMinor: 1n, invoiceTotalMinor: 10n, invoicePaidMinor: -1n },
      { refundMinor: 1n, invoiceTotalMinor: 10n, invoicePaidMinor: 11n },
    ]) {
      const r = bookingRefundCredit(input);
      expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    }
  });
});
