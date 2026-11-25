import { describe, expect, it } from 'vitest';
import { allocateCredit, reversalAmountOf, settlementOf, type CreditLot } from './credit';

const L = (id: string, creditOn: string, remainingMinor: bigint): CreditLot => ({ id, creditOn, remainingMinor });

/** BIL-12 / BR-BIL-05: credit is applied to an invoice oldest lot first (credit date, then id), never beyond the total. */
describe('BIL-12 advance application at posting (pure)', () => {
  it('BIL-12: oldest credit date is used first, whatever the order the lots are given in', () => {
    const lots = [L('b', '2026-06-01', 50_000n), L('a', '2026-01-10', 30_000n)];
    expect(allocateCredit(lots, 60_000n)).toEqual({
      ok: true,
      value: [
        { lotId: 'a', amountMinor: 30_000n },
        { lotId: 'b', amountMinor: 30_000n },
      ],
    });
  });

  it('BIL-12: a partial use leaves the rest of the lot for the next invoice (only the used part is returned)', () => {
    expect(allocateCredit([L('a', '2026-01-10', 90_000n)], 25_000n)).toEqual({
      ok: true,
      value: [{ lotId: 'a', amountMinor: 25_000n }],
    });
  });

  it('BIL-12: an exact total uses exactly the total and no more', () => {
    expect(allocateCredit([L('a', '2026-01-10', 40_000n), L('b', '2026-02-10', 40_000n)], 40_000n)).toEqual({
      ok: true,
      value: [{ lotId: 'a', amountMinor: 40_000n }],
    });
  });

  it('BIL-12: a credit larger than the invoice applies the invoice total once, leaving the lot part-used', () => {
    const out = allocateCredit([L('a', '2026-01-10', 500_000n)], 1_000n);
    expect(out).toEqual({ ok: true, value: [{ lotId: 'a', amountMinor: 1_000n }] });
  });

  it('BIL-12: two lots with the same credit date are used in id order', () => {
    const lots = [L('lot-2', '2026-03-01', 10_000n), L('lot-1', '2026-03-01', 10_000n)];
    expect(allocateCredit(lots, 15_000n)).toEqual({
      ok: true,
      value: [
        { lotId: 'lot-1', amountMinor: 10_000n },
        { lotId: 'lot-2', amountMinor: 5_000n },
      ],
    });
  });

  it('BIL-12: no lot or an exhausted lot gives no application', () => {
    expect(allocateCredit([], 10_000n)).toEqual({ ok: true, value: [] });
    expect(allocateCredit([L('a', '2026-01-10', 0n)], 10_000n)).toEqual({ ok: true, value: [] });
  });

  it('BIL-12: the applied total never exceeds the invoice total, and a zero or negative total applies nothing', () => {
    const lots = [L('a', '2026-01-10', 7_000n), L('b', '2026-01-11', 9_000n)];
    const out = allocateCredit(lots, 12_000n);
    expect(out.ok && out.value.reduce((s, u) => s + u.amountMinor, 0n)).toBe(12_000n);
    expect(allocateCredit(lots, 0n)).toEqual({ ok: true, value: [] });
  });

  it('BIL-12: a negative remainder or a negative owed amount is refused, never clamped', () => {
    expect(allocateCredit([L('a', '2026-01-10', -1n)], 10n).ok).toBe(false);
    expect(allocateCredit([L('a', '2026-01-10', 1n)], -10n).ok).toBe(false);
  });
});

/** BR-BIL-08 / ADR-0011 addendum B: settlement follows the amount paid, applied credit included. */
describe('BR-BIL-08 settlement state follows the amount allocated (ADR-0011)', () => {
  it('BR-BIL-08: nothing allocated is posted, part is partially paid, all is paid', () => {
    expect(settlementOf(100_000n, 0n)).toEqual({ ok: true, value: 'posted' });
    expect(settlementOf(100_000n, 1n)).toEqual({ ok: true, value: 'partially_paid' });
    expect(settlementOf(100_000n, 100_000n)).toEqual({ ok: true, value: 'paid' });
  });

  it('BR-BIL-08: an amount outside 0..total is refused', () => {
    expect(settlementOf(100_000n, 100_001n).ok).toBe(false);
    expect(settlementOf(100_000n, -1n).ok).toBe(false);
  });
});

/** OQ-62: a reversal returns exactly the amount of one live application; a reversed or reversal row cannot be reversed. */
describe('OQ-62 credit application reversal (pure)', () => {
  it('OQ-62: a live application reverses to its negative amount', () => {
    expect(reversalAmountOf({ amountMinor: 25_000n, reversed: false })).toEqual({ ok: true, value: -25_000n });
  });

  it('OQ-62: an application is reversed at most once', () => {
    expect(reversalAmountOf({ amountMinor: 25_000n, reversed: true }).ok).toBe(false);
  });

  it('OQ-62: a reversal row (a negative amount) is never reversed again', () => {
    expect(reversalAmountOf({ amountMinor: -25_000n, reversed: false }).ok).toBe(false);
  });
});
