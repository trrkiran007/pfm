import { describe, expect, it } from 'vitest';
import { bookingRefundCredit, DEPOSIT_LEDGER_ENTRY_TYPES, depositReleaseCredit } from './index';

/**
 * I6 slice 8 (BKG-12, OQ-220, OQ-225 / owner ruling R13, OQ-210, BR-MNY-04). A released deposit is credit given back for the
 * booking: a `deposit_release` lot of the release, at most the deposit line of the booking invoice, applied first to whatever the
 * invoice still owes (an add-to-invoice booking not yet paid, a payment reversed), exactly as a booking refund is (OQ-210). So the
 * part left as free credit is never more than the deposit actually received net of reversals, the deposit counted as the last
 * money the invoice received: free <= max(0, paid - (total - deposit)). No credit is ever created from nothing. Pure; bigint paise.
 */
describe('OQ-225 / R13 / OQ-210 the deposit release credit and its cap', () => {
  it('BKG-12: the ledger type of a released deposit is deposit_released', () => {
    expect(DEPOSIT_LEDGER_ENTRY_TYPES).toEqual(['deposit_released']);
  });

  it.each([
    // [released, deposit line, invoice total, invoice paid, credited, applied, free]
    // A paid invoice (fee 1,500.00 + tax 270.00 + deposit 5,000.00): the release is free credit.
    [500_000n, 500_000n, 677_000n, 677_000n, 500_000n, 0n, 500_000n],
    [350_000n, 500_000n, 677_000n, 677_000n, 350_000n, 0n, 350_000n],
    [0n, 500_000n, 677_000n, 677_000n, 0n, 0n, 0n],
    // Never more than the deposit line.
    [600_000n, 500_000n, 677_000n, 677_000n, 500_000n, 0n, 500_000n],
    // Add to invoice, nothing paid: the release settles the invoice's deposit part; no free credit.
    [500_000n, 500_000n, 677_000n, 0n, 500_000n, 500_000n, 0n],
    [200_000n, 500_000n, 677_000n, 0n, 200_000n, 200_000n, 0n],
    // Paid only the fee and tax: the deposit was never received; the release closes the invoice, no free credit.
    [500_000n, 500_000n, 677_000n, 177_000n, 500_000n, 500_000n, 0n],
    // Paid the fee, tax and 1,000.00 of the deposit: at most that 1,000.00 becomes free credit.
    [500_000n, 500_000n, 677_000n, 277_000n, 500_000n, 400_000n, 100_000n],
    [50_000n, 500_000n, 677_000n, 277_000n, 50_000n, 50_000n, 0n],
  ] as const)(
    'OQ-225: release %s of a deposit line %s on an invoice of %s with %s received: credited %s, applied %s, free %s',
    (released, deposit, total, paid, credited, applied, free) => {
      const r = depositReleaseCredit({
        releasedMinor: released,
        depositLineMinor: deposit,
        invoiceTotalMinor: total,
        invoicePaidMinor: paid,
      });
      expect(r).toEqual({ ok: true, value: { creditedMinor: credited, appliedMinor: applied, freeMinor: free } });
    },
  );

  it('OQ-225 / BR-MNY-04: over every case the free credit is at most the deposit received (the deposit taken as the last money in)', () => {
    const total = 677_000n;
    const deposit = 500_000n;
    for (let paid = 0n; paid <= total; paid += 7_919n)
      for (let released = 0n; released <= deposit + 10_000n; released += 13_337n) {
        const r = depositReleaseCredit({
          releasedMinor: released,
          depositLineMinor: deposit,
          invoiceTotalMinor: total,
          invoicePaidMinor: paid,
        });
        expect(r.ok).toBe(true);
        if (!r.ok) continue;
        const received = paid - (total - deposit) > 0n ? paid - (total - deposit) : 0n;
        expect(r.value.freeMinor).toBeLessThanOrEqual(received);
        expect(r.value.creditedMinor).toBeLessThanOrEqual(released);
        expect(r.value.creditedMinor).toBeLessThanOrEqual(deposit);
        expect(r.value.appliedMinor).toBeLessThanOrEqual(total - paid);
        expect(r.value.appliedMinor + r.value.freeMinor).toBe(r.value.creditedMinor);
      }
  });

  it('OQ-225: inputs out of range are refused (negative amounts, a deposit line above the total, paid above the total)', () => {
    const base = { releasedMinor: 1n, depositLineMinor: 5n, invoiceTotalMinor: 10n, invoicePaidMinor: 10n };
    expect(depositReleaseCredit({ ...base, releasedMinor: -1n }).ok).toBe(false);
    expect(depositReleaseCredit({ ...base, depositLineMinor: -1n }).ok).toBe(false);
    expect(depositReleaseCredit({ ...base, depositLineMinor: 11n }).ok).toBe(false);
    expect(depositReleaseCredit({ ...base, invoicePaidMinor: 11n }).ok).toBe(false);
    expect(depositReleaseCredit({ ...base, invoicePaidMinor: -1n }).ok).toBe(false);
    expect(depositReleaseCredit({ ...base, invoiceTotalMinor: -1n }).ok).toBe(false);
  });
});

describe('R13 / OQ-225 (arch M2) the cap is per invoice: all booking lots together', () => {
  const paid = { invoiceTotalMinor: 677_000n, invoicePaidMinor: 677_000n };

  it('R13: a deposit release after a booking refund lot is capped so both lots never exceed what the invoice received', () => {
    expect(
      depositReleaseCredit({
        releasedMinor: 500_000n,
        depositLineMinor: 500_000n,
        ...paid,
        otherBookingLotsMinor: 400_000n,
      }),
    ).toEqual({ ok: true, value: { creditedMinor: 277_000n, appliedMinor: 0n, freeMinor: 277_000n } });
    expect(
      depositReleaseCredit({
        releasedMinor: 500_000n,
        depositLineMinor: 500_000n,
        ...paid,
        otherBookingLotsMinor: 677_000n,
      }),
    ).toEqual({ ok: true, value: { creditedMinor: 0n, appliedMinor: 0n, freeMinor: 0n } });
    // Other lots below the room left: the deposit line still caps.
    expect(
      depositReleaseCredit({
        releasedMinor: 500_000n,
        depositLineMinor: 500_000n,
        ...paid,
        otherBookingLotsMinor: 100_000n,
      }),
    ).toEqual({ ok: true, value: { creditedMinor: 500_000n, appliedMinor: 0n, freeMinor: 500_000n } });
  });

  it('R13: a booking refund after a deposit release lot is capped the same way', () => {
    expect(bookingRefundCredit({ refundMinor: 677_000n, ...paid, otherBookingLotsMinor: 500_000n })).toEqual({
      ok: true,
      value: { creditedMinor: 177_000n, appliedMinor: 0n, freeMinor: 177_000n },
    });
    expect(bookingRefundCredit({ refundMinor: 100_000n, ...paid, otherBookingLotsMinor: 500_000n })).toEqual({
      ok: true,
      value: { creditedMinor: 100_000n, appliedMinor: 0n, freeMinor: 100_000n },
    });
  });

  it('R13: an unpaid invoice: the lots together never exceed the total; what is applied settles the open balance first', () => {
    expect(
      depositReleaseCredit({
        releasedMinor: 500_000n,
        depositLineMinor: 500_000n,
        invoiceTotalMinor: 677_000n,
        invoicePaidMinor: 400_000n,
        otherBookingLotsMinor: 400_000n,
      }),
    ).toEqual({ ok: true, value: { creditedMinor: 277_000n, appliedMinor: 277_000n, freeMinor: 0n } });
  });

  it('R13: a negative sum of other lots is refused', () => {
    expect(
      depositReleaseCredit({ releasedMinor: 1n, depositLineMinor: 1n, ...paid, otherBookingLotsMinor: -1n }).ok,
    ).toBe(false);
    expect(bookingRefundCredit({ refundMinor: 1n, ...paid, otherBookingLotsMinor: -1n }).ok).toBe(false);
  });
});
