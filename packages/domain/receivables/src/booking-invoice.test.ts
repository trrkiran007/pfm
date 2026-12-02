import { describe, expect, it } from 'vitest';
import {
  allocateBookingCredit,
  bookingCharge,
  bookingInvoiceLines,
  DEPOSIT_LINE_DESCRIPTION,
  invoiceTotals,
  reserveCreditFor,
  type BookingInvoiceSnapshot,
} from './index';

/**
 * I6 slice 4 domain (AMN-04, OQ-11, OQ-208, OQ-212, OQ-213, OQ-229, BR-MNY-02, BR-BIL-05, ADR-0006 step 5). The booking invoice is
 * posted from the booking's charge snapshot, never repriced: the fee line at the snapshot rate with its head, HSN/SAC and
 * description, the deposit untaxed, round-off its own line; the lines must give the snapshot's tax, round-off and total through the
 * one BR-MNY-02 definition (a mismatch is refused, never posted). It is settled from the booking's reserved lots first (not oldest
 * first), then ordinary credit oldest first. Pay from credit reserves usable lots oldest first only when they cover the total.
 * Pure; bigint paise; synthetic values.
 */
const HEAD = '0195f3a0-0000-7000-8000-0000000005c1';
const SNAP: BookingInvoiceSnapshot = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Party Hall booking',
  roundOffEnabled: true,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
};

describe('AMN-04 / OQ-208 / OQ-229 booking invoice lines from the snapshot', () => {
  it('AMN-04: the fee line carries the snapshot head, rate, HSN/SAC and description; the deposit is untaxed (OQ-11)', () => {
    const r = bookingInvoiceLines(SNAP);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.lines).toEqual([
      {
        description: 'Party Hall booking',
        hsnSac: '999652',
        taxRateBp: 1800n,
        amountMinor: 150_000n,
        chargeHeadId: HEAD,
      },
      { description: DEPOSIT_LINE_DESCRIPTION, hsnSac: null, taxRateBp: 0n, amountMinor: 500_000n, chargeHeadId: null },
    ]);
    expect(r.value.roundOffEnabled).toBe(true);
    expect(r.value.totalMinor).toBe(677_000n);
  });

  it.each([
    ['1,000.50 at 18 per cent with round-off on', { feeMinor: 100_050n, depositMinor: 0n, rate: 1800, on: true }],
    ['1,000.50 at 18 per cent with round-off off', { feeMinor: 100_050n, depositMinor: 0n, rate: 1800, on: false }],
    ['a deposit alone', { feeMinor: 0n, depositMinor: 250_000n, rate: 0, on: true }],
    ['a zero-rated fee and a deposit', { feeMinor: 99_999n, depositMinor: 12_345n, rate: 0, on: true }],
    ['28 per cent with a deposit', { feeMinor: 12_345n, depositMinor: 500_000n, rate: 2800, on: true }],
  ])('BKG-02 / OQ-208: the invoice lines of %s give the quote total (the same BR-MNY-02 function)', (_name, c) => {
    const quoted = bookingCharge({
      feeMinor: c.feeMinor,
      depositMinor: c.depositMinor,
      taxRateBp: BigInt(c.rate),
      roundOffEnabled: c.on,
    });
    expect(quoted.ok).toBe(true);
    if (!quoted.ok) return;
    const snap: BookingInvoiceSnapshot = {
      chargeHeadId: c.feeMinor > 0n ? HEAD : null,
      taxRateBp: c.rate,
      hsnSac: c.feeMinor > 0n ? '999652' : null,
      lineDescription: c.feeMinor > 0n ? 'Booking fee' : null,
      roundOffEnabled: c.on,
      feeMinor: c.feeMinor,
      taxMinor: quoted.value.taxMinor,
      depositMinor: c.depositMinor,
      roundOffMinor: quoted.value.roundOffMinor,
      totalMinor: quoted.value.totalMinor,
    };
    const r = bookingInvoiceLines(snap);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const posted = invoiceTotals(r.value.lines, r.value.roundOffEnabled);
    expect(posted.ok && posted.value.totalMinor).toBe(quoted.value.totalMinor);
    expect(posted.ok && posted.value.taxMinor).toBe(quoted.value.taxMinor);
    expect(posted.ok && posted.value.roundOffMinor).toBe(quoted.value.roundOffMinor);
    expect(r.value.lines.length).toBe((c.feeMinor > 0n ? 1 : 0) + (c.depositMinor > 0n ? 1 : 0));
  });

  it.each([
    ['tax', { taxMinor: 27_001n, totalMinor: 677_001n }],
    ['round-off', { roundOffMinor: 1n, totalMinor: 677_001n }],
    ['total', { totalMinor: 677_100n }],
  ])(
    'OQ-240: a snapshot whose %s the lines do not give is refused (BOOKING_CHARGE_INVARIANT), never posted',
    (_n, over) => {
      const r = bookingInvoiceLines({ ...SNAP, ...over });
      expect(!r.ok && r.error.code).toBe('BOOKING_CHARGE_INVARIANT');
    },
  );

  it('F16 / mutant B4: a round-off the lines do not give is refused on the round-off itself, even with the total left as the lines give it', () => {
    const r = bookingInvoiceLines({ ...SNAP, roundOffMinor: 1n });
    expect(!r.ok && r.error.code).toBe('BOOKING_CHARGE_INVARIANT');
    expect(!r.ok && r.error.details).toEqual([expect.objectContaining({ field: 'roundOff' })]);
  });

  it('OQ-208: a fee without its head or description, or a snapshot with nothing to post, is refused', () => {
    expect(bookingInvoiceLines({ ...SNAP, chargeHeadId: null }).ok).toBe(false);
    expect(bookingInvoiceLines({ ...SNAP, lineDescription: null }).ok).toBe(false);
    const nothing = { ...SNAP, feeMinor: 0n, taxMinor: 0n, depositMinor: 0n, totalMinor: 0n };
    expect(bookingInvoiceLines(nothing).ok).toBe(false);
  });
});

describe('OQ-212 / BR-BIL-05 the booking invoice is settled from its own reserved lots first', () => {
  const lot = (id: string, creditOn: string, remainingMinor: bigint, reservedMinor = 0n) => ({
    id,
    creditOn,
    remainingMinor,
    reservedMinor,
  });

  it('OQ-212: the reserved lot pays first even when older ordinary credit exists; ordinary credit is untouched', () => {
    const r = allocateBookingCredit([lot('a', '2026-01-01', 900n), lot('b', '2026-12-01', 0n, 677n)], 677n);
    expect(r.ok && r.value).toEqual([{ lotId: 'b', amountMinor: 677n }]);
  });

  it('BR-BIL-05: what the reservations do not cover is taken from ordinary credit oldest first', () => {
    const r = allocateBookingCredit(
      [lot('c', '2026-03-01', 50n), lot('a', '2026-01-01', 30n), lot('b', '2026-12-01', 10n, 600n)],
      677n,
    );
    expect(r.ok && r.value).toEqual([
      { lotId: 'b', amountMinor: 600n },
      { lotId: 'a', amountMinor: 30n },
      { lotId: 'c', amountMinor: 47n },
    ]);
  });

  it('OQ-212: a reservation larger than the invoice leaves the surplus on its lot (released as ordinary credit by the caller)', () => {
    const r = allocateBookingCredit([lot('b', '2026-12-01', 0n, 1_000n)], 677n);
    expect(r.ok && r.value).toEqual([{ lotId: 'b', amountMinor: 677n }]);
  });

  it('OQ-212: several reserved lots are used in their credit order; a negative amount is refused', () => {
    const r = allocateBookingCredit([lot('y', '2026-02-01', 0n, 400n), lot('x', '2026-01-01', 0n, 400n)], 677n);
    expect(r.ok && r.value).toEqual([
      { lotId: 'x', amountMinor: 400n },
      { lotId: 'y', amountMinor: 277n },
    ]);
    expect(allocateBookingCredit([lot('x', '2026-01-01', -1n)], 1n).ok).toBe(false);
    expect(allocateBookingCredit([lot('x', '2026-01-01', 0n, -1n)], 1n).ok).toBe(false);
    expect(allocateBookingCredit([], -1n).ok).toBe(false);
  });
});

describe('OQ-213 pay from credit reserves usable lots only when they cover the total', () => {
  const lot = (id: string, creditOn: string, remainingMinor: bigint) => ({ id, creditOn, remainingMinor });

  it('OQ-213: usable lots are reserved oldest first, the last in part', () => {
    const r = reserveCreditFor([lot('b', '2026-02-01', 500n), lot('a', '2026-01-01', 300n)], 677n);
    expect(r.ok && r.value).toEqual([
      { lotId: 'a', amountMinor: 300n },
      { lotId: 'b', amountMinor: 377n },
    ]);
  });

  it('OQ-213: credit one paisa short of the total reserves nothing (INSUFFICIENT_CREDIT, no mixed payment)', () => {
    const r = reserveCreditFor([lot('a', '2026-01-01', 676n)], 677n);
    expect(!r.ok && r.error.code).toBe('INSUFFICIENT_CREDIT');
    expect(!r.ok && r.error.details).toEqual([{ usableMinor: '676', totalMinor: '677' }]);
  });

  it('OQ-213: a total of 0 or less is refused', () => {
    expect(reserveCreditFor([lot('a', '2026-01-01', 10n)], 0n).ok).toBe(false);
  });
});
