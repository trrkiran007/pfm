import { describe, expect, it } from 'vitest';
import { parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import { allocate, type OpenInvoice } from './allocation';

/**
 * BR-PAY-04 / PAY-06, property-based, with an independent oracle. The scenarios come from a seeded PRNG (deterministic, no
 * clock). The oracle does not re-run the allocator: it checks the defining properties of oldest-first allocation on the output:
 *  1. every allocation is a positive whole number of paise within its line's open amount, and names a real line;
 *  2. allocated + advance equals the payment, and nothing is negative;
 *  3. ranking lines by (due date, invoice number, charge-head priority, line id) with its own comparator, every line receives
 *     its full open amount before any later-ranked line receives anything (the greedy property), and any advance means every
 *     line is paid in full.
 * Synthetic data only.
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

function scenario(rnd: () => number): { payment: number; invoices: OpenInvoice[] } {
  const count = int(rnd, 1, 6);
  const invoices: OpenInvoice[] = [];
  for (let i = 0; i < count; i++) {
    const month = int(rnd, 1, 12);
    const day = int(rnd, 1, 28);
    const lineCount = int(rnd, 1, 4);
    invoices.push({
      invoiceId: `inv-${i}`,
      invoiceNumber: `PS-2026-${String(int(rnd, 1, 40)).padStart(4, '0')}-${i}`,
      dueDate: parseLocalDate(`2026-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`),
      lines: Array.from({ length: lineCount }, (_, j) => ({
        lineId: `line-${i}-${j}`,
        chargeHeadId: `ch-${j}`,
        priority: int(rnd, 1, 3),
        openMinor: rnd() < 0.1 ? 0 : int(rnd, 1, 500_000),
      })),
    });
  }
  const total = invoices.flatMap((x) => x.lines).reduce((s, l) => s + l.openMinor, 0);
  const payment = rnd() < 0.05 ? 0 : int(rnd, 0, total + 10_000);
  return { payment, invoices };
}

/** The oracle's own ranking: a separate comparator over a flattened, explicit key. */
function rank(invoices: readonly OpenInvoice[]) {
  return invoices
    .flatMap((x) => x.lines.map((l) => ({ invoice: x, line: l })))
    .sort((a, b) => {
      const ka = [a.invoice.dueDate, a.invoice.invoiceNumber, String(a.line.priority).padStart(6, '0'), a.line.lineId];
      const kb = [b.invoice.dueDate, b.invoice.invoiceNumber, String(b.line.priority).padStart(6, '0'), b.line.lineId];
      for (let i = 0; i < ka.length; i++) {
        if (ka[i] !== kb[i]) return ka[i]! < kb[i]! ? -1 : 1;
      }
      return 0;
    });
}

describe('BR-PAY-04 / PAY-06 allocation, property-based against an independent oracle', () => {
  it('BR-PAY-04: 400 seeded scenarios satisfy the defining properties of oldest-first allocation', () => {
    const rnd = prng(20261125);
    for (let n = 0; n < 400; n++) {
      const { payment, invoices } = scenario(rnd);
      const r = allocate(payment, invoices);
      expect(r.ok, `scenario ${n}`).toBe(true);
      if (!r.ok) continue;
      const { allocations, advanceMinor } = r.value;
      const openOf = new Map(invoices.flatMap((x) => x.lines.map((l) => [l.lineId, l.openMinor] as const)));
      const paidOf = new Map<string, number>();

      // 1. each allocation: a positive whole paise amount, at most its line's open amount, naming a real line.
      for (const a of allocations) {
        expect(openOf.has(a.lineId), `scenario ${n} names a real line`).toBe(true);
        expect(Number.isSafeInteger(a.amountMinor) && a.amountMinor > 0, `scenario ${n} positive int`).toBe(true);
        expect(a.amountMinor <= (openOf.get(a.lineId) as number), `scenario ${n} within open`).toBe(true);
        paidOf.set(a.lineId, (paidOf.get(a.lineId) ?? 0) + a.amountMinor);
      }

      // 2. conservation: allocated plus advance is the payment, and advance is never negative.
      const allocated = [...paidOf.values()].reduce((s, v) => s + v, 0);
      expect(advanceMinor).toBeGreaterThanOrEqual(0);
      expect(allocated + advanceMinor, `scenario ${n} conservation`).toBe(payment);

      // 3. greedy oldest-first: walk the oracle's ranking; once a line is not paid in full, nothing later is paid.
      const ranked = rank(invoices);
      let exhausted = false;
      for (const { line } of ranked) {
        const got = paidOf.get(line.lineId) ?? 0;
        if (exhausted) expect(got, `scenario ${n} nothing paid after a short line`).toBe(0);
        if (got < line.openMinor) exhausted = true;
      }
      if (advanceMinor > 0) {
        for (const line of openOf.keys())
          expect(paidOf.get(line) ?? 0, `scenario ${n} advance only after every line is paid`).toBe(openOf.get(line));
      }
    }
  });

  it('BR-MNY-01: the scenarios use whole paise only and every due date is a real calendar day', () => {
    const rnd = prng(7);
    for (let n = 0; n < 50; n++) {
      const { payment, invoices } = scenario(rnd);
      expect(Number.isSafeInteger(payment)).toBe(true);
      for (const x of invoices)
        expect(new Date(`${x.dueDate}T00:00:00Z`).toISOString().slice(0, 10)).toBe(x.dueDate as LocalDate);
    }
  });
});
