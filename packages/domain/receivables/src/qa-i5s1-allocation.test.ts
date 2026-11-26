import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import {
  allocate,
  lineStanding,
  validateManualAllocation,
  type AllocationInvoice,
  type AllocationLine,
  type AllocationResult,
  type ManualInvoiceRequest,
} from './allocation';

/**
 * QA probe, I5 slice 1 (BR-PAY-04, PAY-06, OQ-114, BR-MNY-01): allocation against an oracle of our own. Unlike the slice's own
 * property test (a paisa tape), this oracle uses closed-form clamps over prefix sums:
 * - settlement order: charges with a priority by (priority, position); then charges without one by position; round-off last;
 * - what each line carries: a positive round-off is its own last bucket; with a negative round-off R, line i carries
 *   clamp(total − (gross charges before i), 0, gross_i), so the netting comes off the last-settled charges, and R carries 0;
 * - settled on line i after S paise: clamp(S − D_{i−1}, 0, d_i) with D the prefix of carried amounts;
 * - the share of a new amount A on an invoice settled to S is settledAfter(S + A) − settledAfter(S), positive shares only;
 * - invoices by due date, then number order (then id); each takes min(open, left); the rest is advance.
 * Scenarios come from a seeded PRNG: recurring, ad-hoc and opening invoices (no priority, no charge head), ± round-off, partial
 * prior settlement (paid or credited, invoice level). Synthetic data.
 */
const MAX = 9_007_199_254_740_991n;

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v: bigint, lo: bigint, hi: bigint): bigint => (v < lo ? lo : v > hi ? hi : v);

/** Oracle: the lines in settlement order with what each carries. */
function oracleLines(x: AllocationInvoice): { lineId: string; carry: bigint }[] {
  const charges = x.lines.filter((l) => l.kind === 'charge');
  const withP = charges
    .filter((l) => l.priority !== null && l.priority !== undefined)
    .sort((a, b) => a.priority! - b.priority! || a.position - b.position);
  const withoutP = charges
    .filter((l) => l.priority === null || l.priority === undefined)
    .sort((a, b) => a.position - b.position);
  const ordered: AllocationLine[] = [...withP, ...withoutP, ...x.lines.filter((l) => l.kind === 'round_off')];
  const ro = x.lines.find((l) => l.kind === 'round_off');
  const negative = ro !== undefined && ro.amountMinor < 0n;
  let grossBefore = 0n;
  return ordered.map((l) => {
    if (l.kind === 'round_off') return { lineId: l.lineId, carry: negative ? 0n : l.amountMinor };
    const carry = negative ? clamp(x.totalMinor - grossBefore, 0n, l.amountMinor) : l.amountMinor;
    grossBefore += l.amountMinor;
    return { lineId: l.lineId, carry };
  });
}

function settledPerLine(lines: { carry: bigint }[], s: bigint): bigint[] {
  let before = 0n;
  return lines.map((l) => {
    const v = clamp(s - before, 0n, l.carry);
    before += l.carry;
    return v;
  });
}

function oracleShares(x: AllocationInvoice, add: bigint): { lineId: string; amountMinor: bigint }[] {
  const lines = oracleLines(x);
  const a = settledPerLine(lines, x.settledMinor);
  const b = settledPerLine(lines, x.settledMinor + add);
  return lines.map((l, i) => ({ lineId: l.lineId, amountMinor: b[i]! - a[i]! })).filter((s) => s.amountMinor > 0n);
}

function oracleAllocate(amount: bigint, invoices: readonly AllocationInvoice[]): AllocationResult {
  const sorted = [...invoices].sort(
    (p, q) =>
      (p.dueDate < q.dueDate ? -1 : p.dueDate > q.dueDate ? 1 : 0) ||
      p.numberOrder - q.numberOrder ||
      (p.invoiceId < q.invoiceId ? -1 : 1),
  );
  let left = amount;
  const out: AllocationResult['invoices'][number][] = [];
  for (const x of sorted) {
    const take = clamp(x.totalMinor - x.settledMinor, 0n, left);
    if (take === 0n) continue;
    out.push({ invoiceId: x.invoiceId, amountMinor: take, lines: oracleShares(x, take) });
    left -= take;
  }
  return { invoices: out, advanceMinor: left };
}

const DATES = ['2026-04-10', '2026-05-10', '2026-05-10', '2026-06-10', '2025-03-31'];

let serial = 0;
function randomInvoice(rnd: () => number, numberOrder: number): AllocationInvoice {
  const id = `inv-${String(++serial).padStart(6, '0')}`;
  const kind = rnd();
  // 0-0.5 recurring (priorities, some missing), 0.5-0.75 ad-hoc (no priority), 0.75-1 opening (one line, no head).
  const nCharges = kind < 0.75 ? 1 + Math.floor(rnd() * 5) : 1;
  const positions = Array.from({ length: nCharges + 1 }, (_, i) => i + 1).sort(() => rnd() - 0.5);
  const lines: AllocationLine[] = [];
  let sum = 0n;
  for (let i = 0; i < nCharges; i++) {
    const amount = BigInt(1 + Math.floor(rnd() * (rnd() < 0.2 ? 60 : 250_000)));
    sum += amount;
    lines.push({
      lineId: `${id}-c${i}`,
      kind: 'charge',
      position: positions[i]!,
      chargeHeadId: kind < 0.5 && rnd() < 0.8 ? `head-${i}` : null,
      priority: kind < 0.5 && rnd() < 0.7 ? 1 + Math.floor(rnd() * 3) : null,
      amountMinor: amount,
    });
  }
  const roPick = rnd();
  if (roPick < 0.6) {
    const span = sum < 99n ? sum : 99n;
    let ro = BigInt(Math.floor(rnd() * Number(span * 2n + 1n))) - span;
    if (roPick < 0.1 && sum > 1n) ro = -(sum - 1n < 99n ? sum - 1n : 99n);
    lines.push({ lineId: `${id}-ro`, kind: 'round_off', position: positions[nCharges]!, amountMinor: ro });
    sum += ro;
  }
  const total = sum;
  const s = rnd();
  const partial = BigInt(Math.floor(rnd() * Number(total + 1n)));
  const settled = s < 0.4 ? 0n : s < 0.55 ? total : partial > total ? total : partial;
  return {
    invoiceId: id,
    numberOrder,
    dueDate: parseLocalDate(DATES[Math.floor(rnd() * DATES.length)]!),
    totalMinor: total,
    settledMinor: settled,
    lines,
  };
}

function randomScenario(seed: number): { invoices: AllocationInvoice[]; amount: bigint } {
  const rnd = prng(seed);
  const n = Math.floor(rnd() * 7);
  const orders = Array.from({ length: n }, (_, i) => i * 3 + 1).sort(() => rnd() - 0.5);
  const invoices = orders.map((o) => randomInvoice(rnd, o));
  const open = invoices.reduce((a, x) => a + x.totalMinor - x.settledMinor, 0n);
  const r = rnd();
  const amount =
    r < 0.1
      ? 0n
      : r < 0.25
        ? open
        : r < 0.4
          ? open + BigInt(Math.floor(rnd() * 5000))
          : BigInt(Math.floor(rnd() * Number(open + 1n)));
  return { invoices, amount };
}

const SEEDS = Array.from({ length: 3000 }, (_, i) => 0x51a0 + i * 7919);

describe('BR-PAY-04 / PAY-06 / OQ-114 QA probe: allocate equals an independent oracle', () => {
  it('BR-PAY-04: 3000 seeded scenarios give exactly the oracle result', () => {
    const bad: string[] = [];
    for (const seed of SEEDS) {
      const { invoices, amount } = randomScenario(seed);
      const got = allocate(amount, invoices);
      if (!got.ok) {
        bad.push(`seed ${seed}: ${got.error.code} ${JSON.stringify(got.error.details)}`);
        continue;
      }
      const want = oracleAllocate(amount, invoices);
      try {
        expect(got.value).toEqual(want);
      } catch {
        bad.push(`seed ${seed}`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it('BR-PAY-04: invariants hold on every scenario (breakdown sums, never over open, oldest due first, advance is the rest)', () => {
    for (const seed of SEEDS) {
      const { invoices, amount } = randomScenario(seed);
      const got = allocate(amount, invoices);
      expect(got.ok, `seed ${seed}`).toBe(true);
      if (!got.ok) continue;
      const byId = new Map(invoices.map((x) => [x.invoiceId, x]));
      let total = 0n;
      for (const a of got.value.invoices) {
        const x = byId.get(a.invoiceId)!;
        expect(a.amountMinor > 0n, `seed ${seed}`).toBe(true);
        expect(a.amountMinor <= x.totalMinor - x.settledMinor, `seed ${seed} over open`).toBe(true);
        expect(
          a.lines.reduce((s, l) => s + l.amountMinor, 0n),
          `seed ${seed} breakdown`,
        ).toBe(a.amountMinor);
        for (const l of a.lines) expect(l.amountMinor > 0n, `seed ${seed} share sign`).toBe(true);
        // Line shares never exceed what each line still has open.
        const standing = lineStanding(x);
        expect(standing.ok).toBe(true);
        if (standing.ok)
          for (const l of a.lines) {
            const st = standing.value.find((s) => s.lineId === l.lineId)!;
            expect(l.amountMinor <= st.openMinor, `seed ${seed} line over open`).toBe(true);
          }
        total += a.amountMinor;
      }
      expect(total + got.value.advanceMinor, `seed ${seed} conservation`).toBe(amount);
      // Oldest due first: an invoice later in due order receives money only when every earlier one is now fully settled.
      const got_ = new Map(got.value.invoices.map((a) => [a.invoiceId, a.amountMinor]));
      const sorted = [...invoices].sort(
        (p, q) => (p.dueDate < q.dueDate ? -1 : p.dueDate > q.dueDate ? 1 : 0) || p.numberOrder - q.numberOrder,
      );
      let earlierOpen = false;
      for (const x of sorted) {
        const received = got_.get(x.invoiceId) ?? 0n;
        if (received > 0n) expect(earlierOpen, `seed ${seed} order`).toBe(false);
        if (x.totalMinor - x.settledMinor - received > 0n) earlierOpen = true;
      }
      if (got.value.advanceMinor > 0n) expect(earlierOpen, `seed ${seed} advance while open`).toBe(false);
    }
  });

  it('OQ-114: lineStanding equals the oracle replay on every scenario invoice, and the open amounts sum to the invoice open', () => {
    for (const seed of SEEDS.slice(0, 1000)) {
      for (const x of randomScenario(seed).invoices) {
        const got = lineStanding(x);
        expect(got.ok).toBe(true);
        if (!got.ok) continue;
        const lines = oracleLines(x);
        const settled = settledPerLine(lines, x.settledMinor);
        expect(got.value).toEqual(
          lines.map((l, i) => ({
            lineId: l.lineId,
            dueMinor: l.carry,
            settledMinor: settled[i]!,
            openMinor: l.carry - settled[i]!,
          })),
        );
        expect(got.value.reduce((s, l) => s + l.openMinor, 0n)).toBe(x.totalMinor - x.settledMinor);
        expect(got.value.reduce((s, l) => s + l.dueMinor, 0n)).toBe(x.totalMinor);
      }
    }
  });
});

describe('PAY-06 / OQ-114 QA probe: manual allocation limits against the oracle', () => {
  function oracleManual(
    amount: bigint,
    invoices: readonly AllocationInvoice[],
    requested: readonly ManualInvoiceRequest[],
  ) {
    const byId = new Map(invoices.map((x) => [x.invoiceId, x]));
    const seen = new Set<string>();
    let total = 0n;
    const out: AllocationResult['invoices'][number][] = [];
    for (const r of requested) {
      const x = byId.get(r.invoiceId);
      if (!x || seen.has(r.invoiceId)) return null;
      seen.add(r.invoiceId);
      if (r.amountMinor <= 0n || r.amountMinor > x.totalMinor - x.settledMinor) return null;
      total += r.amountMinor;
      out.push({ invoiceId: r.invoiceId, amountMinor: r.amountMinor, lines: oracleShares(x, r.amountMinor) });
    }
    if (total > amount) return null;
    return { invoices: out, advanceMinor: amount - total };
  }

  it('PAY-06: 3000 seeded manual requests (some over open, duplicated, unknown, zero, over the payment) match the oracle', () => {
    const bad: string[] = [];
    let accepted = 0;
    let refused = 0;
    for (const seed of SEEDS) {
      const rnd = prng(seed ^ 0xa5a5);
      const { invoices } = randomScenario(seed);
      const requested: ManualInvoiceRequest[] = [];
      for (const x of invoices) {
        if (rnd() < 0.3) continue;
        const open = x.totalMinor - x.settledMinor;
        const p = rnd();
        const amt =
          p < 0.05 ? 0n : p < 0.12 ? open + 1n : p < 0.3 ? open : BigInt(Math.floor(rnd() * Number(open + 1n)));
        requested.push({ invoiceId: x.invoiceId, amountMinor: amt });
      }
      if (rnd() < 0.03 && requested.length > 0) requested.push(requested[0]!);
      if (rnd() < 0.03) requested.push({ invoiceId: 'inv-unknown', amountMinor: 1n });
      const sum = requested.reduce((a, r) => a + r.amountMinor, 0n);
      const amount = rnd() < 0.15 && sum > 0n ? sum - 1n : sum + BigInt(Math.floor(rnd() * 1000));
      const want = oracleManual(amount, invoices, requested);
      const got = validateManualAllocation({ amountMinor: amount, invoices, requested });
      if (want === null) {
        refused += 1;
        if (got.ok) bad.push(`seed ${seed}: accepted, oracle refuses`);
        else if (got.error.code !== 'VALIDATION_FAILED') bad.push(`seed ${seed}: code ${got.error.code}`);
      } else {
        accepted += 1;
        if (!got.ok) bad.push(`seed ${seed}: refused ${JSON.stringify(got.error.details)}`);
        else
          try {
            expect(got.value).toEqual(want);
          } catch {
            bad.push(`seed ${seed}: differs`);
          }
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
    expect(accepted).toBeGreaterThan(300);
    expect(refused).toBeGreaterThan(300);
  });
});

describe('BR-PAY-04 / OQ-114 QA probe: hand-picked edges', () => {
  const line = (
    lineId: string,
    amountMinor: bigint,
    position: number,
    priority: number | null = null,
    kind: 'charge' | 'round_off' = 'charge',
  ): AllocationLine => ({ lineId, kind, position, priority: kind === 'round_off' ? null : priority, amountMinor });
  const inv = (
    invoiceId: string,
    lines: AllocationLine[],
    settledMinor = 0n,
    dueDate = '2026-05-10',
    numberOrder = 1,
  ): AllocationInvoice => ({
    invoiceId,
    numberOrder,
    dueDate: parseLocalDate(dueDate),
    totalMinor: lines.reduce((a, l) => a + l.amountMinor, 0n),
    settledMinor,
    lines,
  });

  it('OQ-114: a negative round-off larger than the last charge is netted across two charges; shares never go negative', () => {
    const x = inv('a', [
      line('p1', 1000n, 1, 1),
      line('p2', 30n, 2, 2),
      line('np', 20n, 3),
      line('ro', -45n, 4, null, 'round_off'),
    ]);
    // total 1005: p1 carries 1000, p2 carries 5, np 0, ro 0.
    const r = allocate(1005n, [x]);
    expect(r).toEqual({
      ok: true,
      value: {
        invoices: [
          {
            invoiceId: 'a',
            amountMinor: 1005n,
            lines: [
              { lineId: 'p1', amountMinor: 1000n },
              { lineId: 'p2', amountMinor: 5n },
            ],
          },
        ],
        advanceMinor: 0n,
      },
    });
  });

  it('OQ-114: an invoice whose total is zero (charge cancelled by round-off) takes nothing and is skipped', () => {
    const zero = inv('z', [line('c', 40n, 1, 1), line('ro', -40n, 2, null, 'round_off')], 0n, '2026-01-01');
    const next = inv('n', [line('c2', 100n, 1, 1)], 0n, '2026-02-01', 2);
    expect(allocate(60n, [next, zero])).toEqual({
      ok: true,
      value: {
        invoices: [{ invoiceId: 'n', amountMinor: 60n, lines: [{ lineId: 'c2', amountMinor: 60n }] }],
        advanceMinor: 0n,
      },
    });
  });

  it('BR-PAY-04: an equal due date is broken by number order, not by input order or id', () => {
    const late = inv('a-first-id', [line('l1', 100n, 1)], 0n, '2026-05-10', 9);
    const early = inv('z-last-id', [line('l2', 100n, 1)], 0n, '2026-05-10', 2);
    const r = allocate(150n, [late, early]);
    expect(r.ok && r.value.invoices.map((i) => [i.invoiceId, i.amountMinor])).toEqual([
      ['z-last-id', 100n],
      ['a-first-id', 50n],
    ]);
  });

  it('BR-MNY-01: the largest amount (2^53-1) is accepted and conserved; 2^53 and number money are refused', () => {
    const x = inv('big', [line('b', 1000n, 1)]);
    expect(allocate(MAX, [x])).toEqual({
      ok: true,
      value: {
        invoices: [{ invoiceId: 'big', amountMinor: 1000n, lines: [{ lineId: 'b', amountMinor: 1000n }] }],
        advanceMinor: MAX - 1000n,
      },
    });
    expect(allocate(MAX + 1n, [x]).ok).toBe(false);
    expect(allocate(-1n, [x]).ok).toBe(false);
    expect(allocate(100 as never, [x]).ok).toBe(false);
  });

  it('OQ-114: malformed invoices are refused (VALIDATION_FAILED), never allocated', () => {
    const ok = [line('c', 100n, 1, 1)];
    const cases: AllocationInvoice[] = [
      { ...inv('s', ok), settledMinor: 101n },
      { ...inv('s', ok), settledMinor: -1n },
      { ...inv('t', ok), totalMinor: 99n },
      inv('neg', [line('c', -5n, 1)]),
      inv('pri0', [line('c', 5n, 1, 0)]),
      inv('dup-pos', [line('c1', 5n, 1), line('c2', 5n, 1)]),
      inv('two-ro', [line('c', 500n, 1), line('r1', 1n, 2, null, 'round_off'), line('r2', 1n, 3, null, 'round_off')]),
      {
        ...inv('ro-pri', ok),
        lines: [...ok, { lineId: 'r', kind: 'round_off', position: 2, priority: 1, amountMinor: 0n }],
        totalMinor: 100n,
      },
      { ...inv('no', ok), numberOrder: -1 },
    ];
    for (const x of cases) {
      const r = allocate(10n, [x]);
      expect(r.ok, x.invoiceId).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
    expect(allocate(10n, [inv('d', ok), inv('d', ok)]).ok).toBe(false);
  });

  it('PAY-06: manual allocation refuses a zero amount, a duplicate, an unknown invoice, more than open and more than the payment', () => {
    const a = inv('a', [line('x', 100n, 1)], 40n);
    const b = inv('b', [line('y', 50n, 1)]);
    const v = (amountMinor: bigint, requested: ManualInvoiceRequest[]) =>
      validateManualAllocation({ amountMinor, invoices: [a, b], requested });
    expect(v(100n, [{ invoiceId: 'a', amountMinor: 0n }]).ok).toBe(false);
    expect(v(100n, [{ invoiceId: 'a', amountMinor: 61n }]).ok).toBe(false);
    expect(
      v(100n, [
        { invoiceId: 'a', amountMinor: 10n },
        { invoiceId: 'a', amountMinor: 10n },
      ]).ok,
    ).toBe(false);
    expect(v(100n, [{ invoiceId: 'c', amountMinor: 10n }]).ok).toBe(false);
    expect(
      v(109n, [
        { invoiceId: 'a', amountMinor: 60n },
        { invoiceId: 'b', amountMinor: 50n },
      ]).ok,
    ).toBe(false);
    expect(
      v(110n, [
        { invoiceId: 'b', amountMinor: 50n },
        { invoiceId: 'a', amountMinor: 60n },
      ]),
    ).toEqual({
      ok: true,
      value: {
        invoices: [
          { invoiceId: 'b', amountMinor: 50n, lines: [{ lineId: 'y', amountMinor: 50n }] },
          { invoiceId: 'a', amountMinor: 60n, lines: [{ lineId: 'x', amountMinor: 60n }] },
        ],
        advanceMinor: 0n,
      },
    });
    // PAY-06: staff may allocate to a later invoice and leave an older one open (that is what "manual" means).
    expect(v(10n, [{ invoiceId: 'b', amountMinor: 10n }]).ok).toBe(true);
  });
});
