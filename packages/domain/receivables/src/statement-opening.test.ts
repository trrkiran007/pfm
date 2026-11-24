import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import { buildStatement, type StatementEntry } from './statement';

/**
 * I4 slice 7 fix 2, m1 (BIL-13, BR-PAY-06): the opening position is the sum of the deltas dated before `from`, not the position
 * after the last row in sequence order. Back-dated business dates (I5) are not monotonic in sequence order.
 */
const d = (value: string) => parseLocalDate(value);

function entry(seq: number, businessDate: string, balanceDelta: bigint, before: bigint): StatementEntry {
  return {
    seq,
    businessDate: d(businessDate),
    entryType: 'invoice_posted',
    balanceDelta,
    advanceDelta: 0n,
    balanceAfter: before + balanceDelta,
    advanceAfter: 0n,
    refType: 'invoice',
    refId: `00000000-0000-7000-8000-${String(seq).padStart(12, '0')}`,
  };
}

// Sequence 2 is a back-dated row (business date 20 March, before the period starts on 1 April) written after sequence 1.
const LEDGER: StatementEntry[] = [entry(1, '2026-04-10', 100_000n, 0n), entry(2, '2026-03-20', 50_000n, 100_000n)];

describe('m1 BIL-13 the statement opening is the sum of the deltas dated before the period', () => {
  it('m1: a back-dated row sequenced after an in-range row is opening; the in-range row is not', () => {
    const r = buildStatement({ from: d('2026-04-01'), to: d('2026-04-30'), entries: LEDGER });
    expect(r.ok && r.value.opening).toEqual({ balance: 50_000n, advance: 0n });
    expect(r.ok && r.value.lines.map((l) => [l.seq, l.runningBalance])).toEqual([[1, 150_000n]]);
    expect(r.ok && r.value.closing).toEqual({ balance: 150_000n, advance: 0n });
  });

  it('m1: the running balance is the opening plus the in-range deltas in sequence order, whatever the dates', () => {
    const ledger = [
      entry(1, '2026-04-02', 10_000n, 0n),
      entry(2, '2026-03-01', 5_000n, 10_000n),
      entry(3, '2026-04-03', 2_000n, 15_000n),
    ];
    const r = buildStatement({ from: d('2026-04-01'), to: d('2026-04-30'), entries: ledger });
    expect(r.ok && r.value.opening.balance).toBe(5_000n);
    expect(r.ok && r.value.lines.map((l) => l.runningBalance)).toEqual([15_000n, 17_000n]);
  });
});
