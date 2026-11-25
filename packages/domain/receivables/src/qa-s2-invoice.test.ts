import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import { dueDateFor, invoiceTotals, lineTax, roundOffTo } from './invoice-amounts';
import { isOverdue, type InvoiceState } from './invoice-machine';
import { nextLedgerEntry, recomputeLedger } from './ledger';

/**
 * Independent contract-tester checks for I4 slice 2 (BR-MNY-01, BR-MNY-02, BR-MNY-03, BR-MNY-04, BR-BIL-06, BIL-07),
 * written from the BRD and the OQ-70 ruling with an oracle that shares no code with the implementation: half-up is
 * floor((2n + d) / 2d) on exact integers.
 */
const halfUpDiv = (n: bigint, d: bigint): bigint => (2n * n + d) / (2n * d);
const prng = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
};
const day = (s: string) => parseLocalDate(s);

describe('BR-MNY-02 per-line tax, half-up, against an exact-integer oracle', () => {
  it('BR-MNY-02: every amount 1..600 paise at every basis-point rate in a 29-rate table matches the oracle; CGST + SGST = tax; CGST = floor(tax / 2)', () => {
    const rates = [
      0n,
      1n,
      50n,
      100n,
      125n,
      250n,
      499n,
      500n,
      501n,
      1000n,
      1200n,
      1800n,
      2800n,
      4999n,
      5000n,
      5001n,
      9999n,
      10_000n,
    ];
    for (let amount = 1n; amount <= 600n; amount++) {
      for (const rate of rates) {
        const t = lineTax(amount, rate);
        expect(t.taxMinor, `${amount} at ${rate}`).toBe(halfUpDiv(amount * rate, 10_000n));
        expect(t.cgstMinor + t.sgstMinor).toBe(t.taxMinor);
        expect(t.cgstMinor).toBe(t.taxMinor / 2n);
        expect(t.sgstMinor >= t.cgstMinor && t.sgstMinor - t.cgstMinor <= 1n).toBe(true);
      }
    }
  });

  it('BR-MNY-02: 5,000 random large lines (up to 10^12 paise, any rate) match the oracle with no float error', () => {
    const rnd = prng(20260723);
    for (let i = 0; i < 5000; i++) {
      const amount = BigInt(Math.floor(rnd() * 1_000_000_000_000)) + 1n;
      const rate = BigInt(Math.floor(rnd() * 10_001));
      const t = lineTax(amount, rate);
      expect(t.taxMinor).toBe(halfUpDiv(amount * rate, 10_000n));
    }
  });

  it('BR-MNY-01: money functions refuse a JavaScript number instead of rounding it', () => {
    expect(() => lineTax(100 as unknown as bigint, 1800n)).toThrow(TypeError);
    expect(() => lineTax(100n, 18 as unknown as bigint)).toThrow(TypeError);
    expect(() => roundOffTo(100.5 as unknown as bigint, true)).toThrow(TypeError);
    expect(() => invoiceTotals([{ amountMinor: 100 as unknown as bigint, taxRateBp: 0n }], false)).toThrow(TypeError);
  });

  // 3,000 random invoices against the oracle: a CI runner with coverage on exceeds the default 5 s, so the budget is explicit.
  it(
    'BR-MNY-02: the invoice total is the sum of independently rounded lines and round-off, for 3,000 random invoices',
    { timeout: 60_000 },
    () => {
      const rnd = prng(7);
      for (let i = 0; i < 3000; i++) {
        const n = 1 + Math.floor(rnd() * 6);
        const lines = Array.from({ length: n }, () => ({
          amountMinor: BigInt(1 + Math.floor(rnd() * 5_000_000)),
          taxRateBp: BigInt(Math.floor(rnd() * 10_001)),
        }));
        for (const roundOff of [false, true]) {
          const r = invoiceTotals(lines, roundOff);
          const expectedTax = lines.reduce((s, l) => s + halfUpDiv(l.amountMinor * l.taxRateBp, 10_000n), 0n);
          const subtotal = lines.reduce((s, l) => s + l.amountMinor, 0n);
          const payable = subtotal + expectedTax;
          const nearest = halfUpDiv(payable, 100n) * 100n;
          if (!r.ok) {
            // The only refusal is a payable that rounds to zero.
            expect(roundOff && nearest === 0n).toBe(true);
            continue;
          }
          expect(r.value.taxMinor).toBe(expectedTax);
          expect(r.value.subtotalMinor).toBe(subtotal);
          expect(r.value.roundOffMinor).toBe(roundOff ? nearest - payable : 0n);
          expect(r.value.totalMinor).toBe(subtotal + expectedTax + r.value.roundOffMinor);
          expect(r.value.lines.reduce((s, l) => s + l.taxMinor, 0n)).toBe(r.value.taxMinor);
          if (roundOff) expect(r.value.totalMinor % 100n).toBe(0n);
          expect(r.value.roundOffMinor >= -49n && r.value.roundOffMinor <= 50n).toBe(true); // half-up: +50 yes, -50 never
        }
      }
    },
  );

  it('BR-MNY-02: rounding to the rupee is half-up in both directions (x.50 up, x.49 down), including exact .50 on a negative-free scale', () => {
    expect(roundOffTo(100_050n, true)).toBe(50n);
    expect(roundOffTo(100_049n, true)).toBe(-49n);
    expect(roundOffTo(100_051n, true)).toBe(49n);
    expect(roundOffTo(100_000n, true)).toBe(0n);
    expect(roundOffTo(100_050n, false)).toBe(0n);
    expect(roundOffTo(50n, true)).toBe(50n);
    expect(roundOffTo(49n, true)).toBe(-49n);
  });

  it('OQ-72: zero and negative lines and a zero total are refused, with nothing computed', () => {
    expect(invoiceTotals([], false).ok).toBe(false);
    expect(invoiceTotals([{ amountMinor: 0n, taxRateBp: 0n }], false).ok).toBe(false);
    expect(invoiceTotals([{ amountMinor: -5n, taxRateBp: 0n }], false).ok).toBe(false);
    expect(invoiceTotals([{ amountMinor: 49n, taxRateBp: 0n }], true).ok).toBe(false);
    expect(invoiceTotals([{ amountMinor: 1n, taxRateBp: 10_001n }], false).ok).toBe(false);
    expect(invoiceTotals([{ amountMinor: 1n, taxRateBp: -1n }], false).ok).toBe(false);
  });
});

describe('BR-BIL-06 isOverdue: from the start of the day after the due date, only while posted or partially paid', () => {
  const states: InvoiceState[] = ['draft', 'posted', 'partially_paid', 'paid', 'cancelled'];
  const open = new Set<InvoiceState>(['posted', 'partially_paid']);
  it.each([
    ['2026-12-08', '2026-12-07', false],
    ['2026-12-08', '2026-12-08', false],
    ['2026-12-08', '2026-12-09', true],
    ['2026-12-31', '2027-01-01', true], // year end
    ['2028-02-28', '2028-02-29', true], // leap day is the day after
    ['2028-02-29', '2028-02-29', false],
    ['2027-02-28', '2027-03-01', true],
    ['2026-12-08', '2030-01-01', true],
  ])('BR-BIL-06: due %s, today %s -> overdue %s for open states, never for the others', (due, today, expected) => {
    for (const state of states)
      expect(isOverdue(day(due), day(today), state), `${state}`).toBe(expected && open.has(state));
  });
});

describe('BIL-07 due date = issue date + offset (0 to 90 days)', () => {
  it.each([
    ['2026-11-23', 0, '2026-11-23'],
    ['2026-11-23', 15, '2026-12-08'],
    ['2026-12-20', 15, '2027-01-04'],
    ['2028-02-20', 15, '2028-03-06'],
    ['2026-01-31', 90, '2026-05-01'],
  ])('BIL-07: %s + %i days is %s', (issue, offset, due) => {
    expect(dueDateFor(day(issue), offset)).toBe(due);
  });
  it.each([-1, 91, 1.5, Number.NaN])('OQ-81: an offset of %s is refused', (offset) => {
    expect(() => dueDateFor(day('2026-11-23'), offset)).toThrow();
  });
});

describe('BR-MNY-03 / BR-MNY-04 the ledger is the only balance recomputation', () => {
  it('BR-MNY-04: a long random history recomputes to the chain of balances the engine would have stored', () => {
    const rnd = prng(99);
    let seq = 0;
    let balance = 0n;
    let advance = 0n;
    const entries: { balanceDelta: bigint; advanceDelta: bigint }[] = [];
    for (let i = 0; i < 2000; i++) {
      const up = balance === 0n || rnd() < 0.6;
      const delta = up ? BigInt(1 + Math.floor(rnd() * 1_000_000)) : -BigInt(1 + Math.floor(rnd() * Number(balance)));
      const entry = { balanceDelta: delta, advanceDelta: 0n };
      const next = nextLedgerEntry({ seq, balance, advance }, entry);
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      seq = next.value.seq;
      balance = next.value.balanceAfter;
      advance = next.value.advanceAfter;
      entries.push(entry);
    }
    const r = recomputeLedger(entries);
    expect(r).toEqual({ ok: true, value: { balance, advance } });
    expect(seq).toBe(2000);
  });

  it('BR-MNY-03: an empty entry, a negative balance and number-typed deltas are refused', () => {
    expect(nextLedgerEntry({ seq: 0, balance: 0n, advance: 0n }, { balanceDelta: 0n, advanceDelta: 0n }).ok).toBe(
      false,
    );
    expect(nextLedgerEntry({ seq: 3, balance: 100n, advance: 0n }, { balanceDelta: -101n, advanceDelta: 0n }).ok).toBe(
      false,
    );
    expect(nextLedgerEntry({ seq: 3, balance: 100n, advance: 0n }, { balanceDelta: -100n, advanceDelta: 0n }).ok).toBe(
      true,
    );
    expect(() =>
      nextLedgerEntry({ seq: 0, balance: 0n, advance: 0n }, { balanceDelta: 5 as unknown as bigint, advanceDelta: 0n }),
    ).toThrow(TypeError);
    expect(
      recomputeLedger([
        { balanceDelta: 10n, advanceDelta: 0n },
        { balanceDelta: -11n, advanceDelta: 0n },
      ]).ok,
    ).toBe(false);
  });
});
