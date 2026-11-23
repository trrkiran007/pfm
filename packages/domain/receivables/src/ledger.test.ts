import { describe, expect, it } from 'vitest';
import { LEDGER_ENTRY_TYPES, nextLedgerEntry, recomputeLedger, type LedgerDelta } from './ledger';

/** BR-MNY-03 / BR-MNY-04 / ADR-0015: the ledger is the only source of the two cached balances. */
describe('BR-MNY-04 ledger apply: the recomputation equals the cached balances', () => {
  it('BR-MNY-04: dues and advances are summed in ledger order', () => {
    const entries: LedgerDelta[] = [
      { balanceDelta: 100_000n, advanceDelta: 0n }, // invoice posted
      { balanceDelta: 0n, advanceDelta: 25_000n }, // opening advance
      { balanceDelta: -40_000n, advanceDelta: 0n }, // part of an invoice settled
    ];
    expect(recomputeLedger(entries)).toEqual({ ok: true, value: { balance: 60_000n, advance: 25_000n } });
  });

  it('BR-MNY-04: an empty ledger is zero dues and zero advance', () => {
    expect(recomputeLedger([])).toEqual({ ok: true, value: { balance: 0n, advance: 0n } });
  });

  it('BR-MNY-04: a ledger that would drive dues or advance negative is refused, not clamped', () => {
    const r = recomputeLedger([{ balanceDelta: -1n, advanceDelta: 0n }]);
    expect(r.ok).toBe(false);
  });

  it('BR-MNY-04: a row with no delta on either side is refused', () => {
    const r = recomputeLedger([{ balanceDelta: 0n, advanceDelta: 0n }]);
    expect(r.ok).toBe(false);
  });
});

describe('BR-MNY-03 nextLedgerEntry: one row per financial change, with the after values and the sequence', () => {
  const start = { seq: 0, balance: 0n, advance: 0n };

  it('BR-MNY-03: the first row is sequence 1 and carries the balances after it', () => {
    const r = nextLedgerEntry(start, { balanceDelta: 118_000n, advanceDelta: 0n });
    expect(r).toEqual({ ok: true, value: { seq: 1, balanceAfter: 118_000n, advanceAfter: 0n } });
  });

  it('BR-MNY-03: the sequence and the after values follow the previous row', () => {
    const after1 = nextLedgerEntry(start, { balanceDelta: 118_000n, advanceDelta: 0n });
    if (!after1.ok) throw new Error('setup');
    const r = nextLedgerEntry(
      { seq: 1, balance: 118_000n, advance: 0n },
      { balanceDelta: -118_000n, advanceDelta: 0n },
    );
    expect(r).toEqual({ ok: true, value: { seq: 2, balanceAfter: 0n, advanceAfter: 0n } });
  });

  it('BR-MNY-03: a row that would make dues negative is refused', () => {
    const r = nextLedgerEntry(start, { balanceDelta: -1n, advanceDelta: 0n });
    expect(r.ok).toBe(false);
  });

  it('BR-MNY-03: a zero delta is refused (a ledger row always moves something)', () => {
    expect(nextLedgerEntry(start, { balanceDelta: 0n, advanceDelta: 0n }).ok).toBe(false);
  });

  it('ADR-0015: the entry types of slice 2 are the ADR-0015 ones and nothing else', () => {
    expect([...LEDGER_ENTRY_TYPES]).toEqual([
      'opening_due',
      'opening_advance',
      'invoice_posted',
      'invoice_cancelled',
      'credit_applied',
      'credit_reversed',
    ]);
  });

  it('BR-MNY-01: amounts are bigint; a JavaScript number is refused with TypeError', () => {
    expect(() => nextLedgerEntry(start, { balanceDelta: 5 as unknown as bigint, advanceDelta: 0n })).toThrow(TypeError);
  });
});

/** BR-MNY-01: a balance may not pass 2^53-1 paise; the next row is refused, never rounded (AMOUNT_OUT_OF_RANGE). */
describe('BR-MNY-01 ledger balances stay within 2^53-1 paise', () => {
  const MAX = 9_007_199_254_740_991n;

  it('BR-MNY-01: a balance of exactly 2^53-1 paise is accepted', () => {
    const r = nextLedgerEntry({ seq: 0, balance: MAX - 5n, advance: 0n }, { balanceDelta: 5n, advanceDelta: 0n });
    expect(r.ok).toBe(true);
  });

  it('BR-MNY-01: a balance beyond 2^53-1 paise is AMOUNT_OUT_OF_RANGE', () => {
    const r = nextLedgerEntry({ seq: 0, balance: MAX, advance: 0n }, { balanceDelta: 1n, advanceDelta: 0n });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('AMOUNT_OUT_OF_RANGE');
  });
});
