import { describe, expect, it } from 'vitest';
import { parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import { allocate, validateManualAllocation, type AllocationInvoice, type AllocationLine } from './allocation';

/**
 * BR-PAY-04 / PAY-06 / OQ-114, property-based, against an independent oracle. The scenarios come from a seeded PRNG
 * (deterministic, no clock). The oracle never calls the allocator's helpers: it lays each invoice out as a tape of single
 * paise, one cell per paisa labelled with its line, in its own settlement order (lines with a priority by priority and
 * position, then lines without one by position, a positive round-off appended last, a negative round-off cut from the end of
 * the tape). The invoice's settled amount covers the first cells; a new amount covers the next ones. The breakdown of an
 * allocation is the count of each label in the cells it covers. Scenarios cover recurring, ad-hoc and opening invoices,
 * positive and negative round-off, lines without a priority, and invoices partly settled by advance credit. Synthetic data.
 */

/** mulberry32: a small seeded PRNG. The seed is fixed per run, so a failure is reproducible. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (rnd: () => number, min: number, max: number) => min + Math.floor(rnd() * (max - min + 1));
const pad = (n: number) => String(n).padStart(2, '0');

type Kind = 'recurring' | 'ad_hoc' | 'opening';

function invoiceOf(rnd: () => number, i: number): AllocationInvoice {
  const kind: Kind = (['recurring', 'ad_hoc', 'opening'] as const)[int(rnd, 0, 2)]!;
  const lineCount = kind === 'opening' ? int(rnd, 1, 2) : int(rnd, 1, 4);
  const lines: AllocationLine[] = [];
  for (let j = 0; j < lineCount; j++) {
    const priority = kind === 'recurring' ? int(rnd, 1, 3) : kind === 'ad_hoc' && rnd() < 0.5 ? int(rnd, 1, 3) : null;
    lines.push({
      lineId: `line-${i}-${j}`,
      kind: 'charge',
      position: j + 1,
      chargeHeadId: priority === null ? null : `head-${j}`,
      priority,
      amountMinor: BigInt(int(rnd, 1, 900)),
    });
  }
  const charges = lines.reduce((s, l) => s + Number(l.amountMinor), 0);
  if (kind !== 'opening' && rnd() < 0.6) {
    const r = int(rnd, -Math.min(99, charges), 99);
    // The round-off line takes a random position: the rule settles it last wherever it sits.
    lines.splice(int(rnd, 0, lines.length), 0, {
      lineId: `line-${i}-r`,
      kind: 'round_off',
      position: 0,
      chargeHeadId: null,
      priority: null,
      amountMinor: BigInt(r),
    });
  }
  lines.forEach((l, k) => Object.assign(l, { position: k + 1 }));
  const total = lines.reduce((s, l) => s + l.amountMinor, 0n);
  const u = rnd();
  // Settled: none, all, or part (paid earlier or credited from advance at posting).
  const settled = u < 0.4 ? 0n : u < 0.5 ? total : BigInt(int(rnd, 0, Number(total)));
  return {
    invoiceId: `inv-${i}`,
    numberOrder: int(rnd, 1, 40) * 100 + i,
    dueDate: parseLocalDate(`2026-${pad(int(rnd, 1, 12))}-${pad(int(rnd, 1, 28))}`),
    totalMinor: total,
    settledMinor: settled,
    lines,
  };
}

function scenario(rnd: () => number): { payment: bigint; invoices: AllocationInvoice[] } {
  const invoices = Array.from({ length: int(rnd, 1, 5) }, (_, i) => invoiceOf(rnd, i));
  const open = invoices.reduce((s, x) => s + Number(x.totalMinor - x.settledMinor), 0);
  const payment = rnd() < 0.05 ? 0n : BigInt(int(rnd, 0, open + 500));
  return { payment, invoices };
}

/** The oracle's tape of one invoice: one label per paisa, in the oracle's own settlement order. */
function tape(x: AllocationInvoice): string[] {
  const charges = x.lines.filter((l) => l.kind === 'charge');
  const keyed = charges.map((l) => ({
    l,
    key: `${l.priority === null || l.priority === undefined ? 1 : 0}|${String(l.priority ?? 0).padStart(4, '0')}|${String(l.position).padStart(4, '0')}`,
  }));
  keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const cells: string[] = [];
  for (const { l } of keyed) for (let k = 0n; k < l.amountMinor; k++) cells.push(l.lineId);
  for (const r of x.lines.filter((l) => l.kind === 'round_off')) {
    if (r.amountMinor >= 0n) for (let k = 0n; k < r.amountMinor; k++) cells.push(r.lineId);
    else cells.length = cells.length + Number(r.amountMinor);
  }
  return cells;
}

/** The oracle's breakdown of cells [from, from + amount) of an invoice's tape. */
function slice(x: AllocationInvoice, from: bigint, amount: bigint): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const label of tape(x).slice(Number(from), Number(from + amount))) out.set(label, (out.get(label) ?? 0n) + 1n);
  return out;
}

const dueOrder = (a: AllocationInvoice, b: AllocationInvoice) =>
  a.dueDate !== b.dueDate
    ? (a.dueDate as LocalDate) < b.dueDate
      ? -1
      : 1
    : a.numberOrder - b.numberOrder || (a.invoiceId < b.invoiceId ? -1 : a.invoiceId > b.invoiceId ? 1 : 0);

const asMap = (lines: readonly { lineId: string; amountMinor: bigint }[]) => {
  const m = new Map<string, bigint>();
  for (const l of lines) {
    expect(l.amountMinor > 0n, 'every breakdown entry is positive').toBe(true);
    expect(m.has(l.lineId), 'a line appears once in a breakdown').toBe(false);
    m.set(l.lineId, l.amountMinor);
  }
  return m;
};

describe('BR-PAY-04 / PAY-06 / OQ-114 allocation, property-based against an independent oracle', () => {
  it('BR-PAY-04: 500 seeded scenarios match the oracle at invoice level and line by line', () => {
    const rnd = prng(20261126);
    for (let n = 0; n < 500; n++) {
      const { payment, invoices } = scenario(rnd);
      const r = allocate(payment, invoices);
      expect(r.ok, `scenario ${n}`).toBe(true);
      if (!r.ok) continue;

      // The oracle: oldest due first, then number order, then id; each open invoice filled before the next gets anything.
      let left = payment;
      const expected: { invoiceId: string; amount: bigint; lines: Map<string, bigint> }[] = [];
      for (const x of [...invoices].sort(dueOrder)) {
        const open = x.totalMinor - x.settledMinor;
        const take = open < left ? open : left;
        if (take > 0n) expected.push({ invoiceId: x.invoiceId, amount: take, lines: slice(x, x.settledMinor, take) });
        left -= take;
      }

      expect(
        r.value.invoices.map((a) => [a.invoiceId, a.amountMinor]),
        `scenario ${n} invoice-level order and amounts`,
      ).toEqual(expected.map((e) => [e.invoiceId, e.amount]));
      expect(r.value.advanceMinor, `scenario ${n} advance`).toBe(left);
      for (const [k, a] of r.value.invoices.entries()) {
        const sum = a.lines.reduce((s, l) => s + l.amountMinor, 0n);
        expect(sum, `scenario ${n} breakdown sums to the invoice-level amount`).toBe(a.amountMinor);
        expect(asMap(a.lines), `scenario ${n} breakdown of ${a.invoiceId}`).toEqual(expected[k]!.lines);
      }
    }
  });

  it('PAY-06: 300 seeded manual allocations are broken down as the oracle says, and an excess over the open amount is refused', () => {
    const rnd = prng(1126);
    for (let n = 0; n < 300; n++) {
      const { invoices } = scenario(rnd);
      const requested = invoices
        .filter((x) => x.totalMinor > x.settledMinor && rnd() < 0.7)
        .map((x) => ({
          invoiceId: x.invoiceId,
          amountMinor: BigInt(int(rnd, 1, Number(x.totalMinor - x.settledMinor))),
        }));
      const sum = requested.reduce((s, q) => s + q.amountMinor, 0n);
      const amount = sum + BigInt(int(rnd, 0, 300));
      const r = validateManualAllocation({ amountMinor: amount, invoices, requested });
      expect(r.ok, `manual ${n}`).toBe(true);
      if (!r.ok) continue;
      expect(r.value.advanceMinor).toBe(amount - sum);
      for (const [k, a] of r.value.invoices.entries()) {
        const x = invoices.find((i) => i.invoiceId === a.invoiceId)!;
        expect(a.invoiceId).toBe(requested[k]!.invoiceId);
        expect(a.amountMinor).toBe(requested[k]!.amountMinor);
        expect(asMap(a.lines), `manual ${n} breakdown`).toEqual(slice(x, x.settledMinor, a.amountMinor));
      }
      const first = requested[0];
      if (first) {
        const x = invoices.find((i) => i.invoiceId === first.invoiceId)!;
        const over = [{ invoiceId: first.invoiceId, amountMinor: x.totalMinor - x.settledMinor + 1n }];
        expect(validateManualAllocation({ amountMinor: amount + 10_000n, invoices, requested: over }).ok).toBe(false);
      }
    }
  });

  it('BR-MNY-01: the scenarios use bigint paise, lines that sum to the total, and real calendar due dates', () => {
    const rnd = prng(7);
    for (let n = 0; n < 50; n++) {
      const { payment, invoices } = scenario(rnd);
      expect(typeof payment).toBe('bigint');
      for (const x of invoices) {
        expect(x.lines.reduce((s, l) => s + l.amountMinor, 0n)).toBe(x.totalMinor);
        expect(new Date(`${x.dueDate}T00:00:00Z`).toISOString().slice(0, 10)).toBe(x.dueDate);
      }
    }
  });
});
