import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import { buildStatement, MAX_STATEMENT_DAYS, type StatementEntry } from './statement';

const d = (value: string) => parseLocalDate(value);

/** A ledger row as stored: the balances after it are the writer's; the statement must agree with a recomputation. */
function row(
  seq: number,
  businessDate: string,
  balanceDelta: bigint,
  advanceDelta: bigint,
  before: { balance: bigint; advance: bigint },
  entryType: StatementEntry['entryType'] = 'invoice_posted',
): StatementEntry {
  return {
    seq,
    businessDate: d(businessDate),
    entryType,
    balanceDelta,
    advanceDelta,
    balanceAfter: before.balance + balanceDelta,
    advanceAfter: before.advance + advanceDelta,
    refType: 'invoice',
    refId: `00000000-0000-7000-8000-${String(seq).padStart(12, '0')}`,
  };
}

/** Ledger of one account: a posted invoice of 1000.00, a credit application of 400.00, a cancellation of 200.00. */
const LEDGER: StatementEntry[] = [
  row(1, '2026-03-31', 100_000n, 0n, { balance: 0n, advance: 0n }),
  row(2, '2026-04-05', -40_000n, 40_000n, { balance: 100_000n, advance: 0n }, 'credit_applied'),
  row(3, '2026-04-10', 50_000n, 0n, { balance: 60_000n, advance: 40_000n }),
  row(4, '2026-04-30', -20_000n, 0n, { balance: 110_000n, advance: 40_000n }, 'invoice_cancelled'),
];

describe('BIL-13 statement (pure function)', () => {
  it('BIL-13: the opening balance is the ledger position before `from`; entries follow in ledger order', () => {
    const r = buildStatement({ from: d('2026-04-01'), to: d('2026-04-30'), entries: LEDGER });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.opening).toEqual({ balance: 100_000n, advance: 0n });
    expect(r.value.lines.map((l) => l.seq)).toEqual([2, 3, 4]);
    expect(r.value.closing).toEqual({ balance: 90_000n, advance: 40_000n });
  });

  it('BR-MNY-04: the running balance equals the ledger recomputation at every row', () => {
    const r = buildStatement({ from: d('2026-03-01'), to: d('2026-04-30'), entries: LEDGER });
    if (!r.ok) throw new Error('expected a statement');
    let balance = 0n;
    let advance = 0n;
    for (const line of r.value.lines) {
      balance += line.balanceDelta;
      advance += line.advanceDelta;
      expect(line.runningBalance).toBe(balance);
      expect(line.runningAdvance).toBe(advance);
      expect(line.runningBalance).toBe(line.balanceAfter);
      expect(line.runningAdvance).toBe(line.advanceAfter);
    }
    expect(r.value.closing.balance).toBe(balance);
    expect(r.value.closing.advance).toBe(advance);
  });

  it('BR-MNY-04: a cached balance that disagrees with the ledger refuses the statement (never repaired)', () => {
    const tampered = LEDGER.map((e, i) => (i === 2 ? { ...e, balanceAfter: e.balanceAfter + 1n } : e));
    const r = buildStatement({ from: d('2026-04-01'), to: d('2026-04-30'), entries: tampered });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('BIL-13: an account with no rows in range has the opening position as both balances', () => {
    const r = buildStatement({ from: d('2026-06-01'), to: d('2026-06-30'), entries: LEDGER });
    if (!r.ok) throw new Error('expected a statement');
    expect(r.value.lines).toEqual([]);
    expect(r.value.opening).toEqual(r.value.closing);
    expect(r.value.closing).toEqual({ balance: 90_000n, advance: 40_000n });
  });

  it('BIL-13: an empty ledger yields zero balances', () => {
    const r = buildStatement({ from: d('2026-04-01'), to: d('2026-04-30'), entries: [] });
    if (!r.ok) throw new Error('expected a statement');
    expect(r.value.opening).toEqual({ balance: 0n, advance: 0n });
    expect(r.value.closing).toEqual({ balance: 0n, advance: 0n });
    expect(r.value.lines).toEqual([]);
  });

  it('BIL-13: property-timezone boundaries, the day before `from` is opening, `to` itself is included, the day after is not', () => {
    const r = buildStatement({ from: d('2026-04-05'), to: d('2026-04-10'), entries: LEDGER });
    if (!r.ok) throw new Error('expected a statement');
    expect(r.value.opening).toEqual({ balance: 100_000n, advance: 0n });
    expect(r.value.lines.map((l) => l.seq)).toEqual([2, 3]);
    expect(r.value.closing).toEqual({ balance: 110_000n, advance: 40_000n });
  });

  it('BIL-13: a single-day statement includes exactly the rows of that local day', () => {
    const r = buildStatement({ from: d('2026-04-10'), to: d('2026-04-10'), entries: LEDGER });
    if (!r.ok) throw new Error('expected a statement');
    expect(r.value.lines.map((l) => l.seq)).toEqual([3]);
  });

  it('BIL-13: rows are ordered by sequence even when the caller passes them out of order', () => {
    const r = buildStatement({ from: d('2026-03-01'), to: d('2026-04-30'), entries: [...LEDGER].reverse() });
    if (!r.ok) throw new Error('expected a statement');
    expect(r.value.lines.map((l) => l.seq)).toEqual([1, 2, 3, 4]);
  });

  it('BIL-13: a range that starts after it ends is refused (INVALID_STATE)', () => {
    const r = buildStatement({ from: d('2026-05-01'), to: d('2026-04-01'), entries: LEDGER });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('INVALID_STATE');
  });

  it('BIL-13: the range is bounded; the maximum is 366 days and a longer range is refused', () => {
    expect(MAX_STATEMENT_DAYS).toBe(366);
    const ok = buildStatement({ from: d('2026-01-01'), to: d('2027-01-01'), entries: LEDGER });
    expect(ok.ok).toBe(true);
    const tooLong = buildStatement({ from: d('2026-01-01'), to: d('2027-01-02'), entries: LEDGER });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error.code).toBe('INVALID_STATE');
  });

  it('BR-MNY-04: an account with a reversal of a credit application keeps the running advance non-negative and exact', () => {
    const reversed: StatementEntry[] = [
      ...LEDGER,
      row(5, '2026-05-02', 40_000n, -40_000n, { balance: 90_000n, advance: 40_000n }, 'credit_reversed'),
    ];
    const r = buildStatement({ from: d('2026-05-01'), to: d('2026-05-31'), entries: reversed });
    if (!r.ok) throw new Error('expected a statement');
    expect(r.value.opening).toEqual({ balance: 90_000n, advance: 40_000n });
    expect(r.value.closing).toEqual({ balance: 130_000n, advance: 0n });
    expect(r.value.lines.every((l) => l.runningAdvance >= 0n)).toBe(true);
  });

  it('BIL-13: money is bigint paise end to end (BR-MNY-01)', () => {
    const r = buildStatement({ from: d('2026-03-01'), to: d('2026-04-30'), entries: LEDGER });
    if (!r.ok) throw new Error('expected a statement');
    for (const line of r.value.lines) {
      expect(typeof line.runningBalance).toBe('bigint');
      expect(typeof line.runningAdvance).toBe('bigint');
    }
    expect(typeof r.value.closing.balance).toBe('bigint');
  });
});
