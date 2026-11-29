import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import {
  allocate,
  lineStanding,
  validateManualAllocation,
  type AllocationInvoice,
  type AllocationLine,
  type AllocationResult,
} from './allocation';

/**
 * BR-PAY-04, PAY-06 and OQ-114 (owner ruling 2026-11-26). The invoice's settled amount (paid or credited, at invoice level) is
 * the truth; line allocations are a breakdown that always sums to the invoice-level allocation. A line's open amount comes from
 * replaying the invoice's settled amount over its lines in priority order: lines with a priority by priority, then lines
 * without one by position, round-off last and netted. A new amount goes to the oldest due date first, then number order, then
 * that line order; the remainder is advance. Manual allocation is validated at invoice level and broken down the same way.
 * Money is bigint paise (BR-MNY-01). Synthetic ids only.
 */
const d = parseLocalDate;

const charge = (
  lineId: string,
  position: number,
  amountMinor: bigint,
  priority: number | null = null,
): AllocationLine => ({
  lineId,
  kind: 'charge',
  position,
  chargeHeadId: priority === null ? null : `head-${lineId}`,
  priority,
  amountMinor,
});
const roundOff = (lineId: string, position: number, amountMinor: bigint): AllocationLine => ({
  lineId,
  kind: 'round_off',
  position,
  chargeHeadId: null,
  priority: null,
  amountMinor,
});

const inv = (
  invoiceId: string,
  numberOrder: number,
  dueDate: string,
  lines: AllocationLine[],
  settledMinor = 0n,
): AllocationInvoice => ({
  invoiceId,
  numberOrder,
  dueDate: d(dueDate),
  totalMinor: lines.reduce((s, l) => s + l.amountMinor, 0n),
  settledMinor,
  lines,
});

const INV1 = inv('inv-1', 1, '2026-11-01', [charge('L3', 1, 50_000n, 1)]);
const INV2 = inv('inv-2', 2, '2026-11-05', [charge('L1', 1, 30_000n, 2), charge('L2', 2, 20_000n, 1)]);

/** The result as plain tuples: [invoice, amount, [[line, amount], ...]] and the advance. */
const shape = (r: ReturnType<typeof allocate>) => {
  if (!r.ok) throw new Error(`expected an allocation, got ${r.error.code}`);
  return flat(r.value);
};
const flat = (v: AllocationResult) => ({
  invoices: v.invoices.map((x) => [x.invoiceId, x.amountMinor, x.lines.map((l) => [l.lineId, l.amountMinor])]),
  advance: v.advanceMinor,
});
const refusedWith = (r: { ok: boolean; error?: { code: string } }, code = 'VALIDATION_FAILED') => {
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error?.code).toBe(code);
};

describe('BR-PAY-04 oldest due date first, then charge-head priority within an invoice', () => {
  it('BR-PAY-04: a payment that covers the oldest invoice and part of the next pays the oldest first and the next by priority', () => {
    expect(shape(allocate(60_000n, [INV2, INV1]))).toEqual({
      invoices: [
        ['inv-1', 50_000n, [['L3', 50_000n]]],
        ['inv-2', 10_000n, [['L2', 10_000n]]],
      ],
      advance: 0n,
    });
  });

  it('PAY-06: within an invoice the lower priority number is allocated first (L2 before L1)', () => {
    expect(shape(allocate(45_000n, [INV2]))).toEqual({
      invoices: [
        [
          'inv-2',
          45_000n,
          [
            ['L2', 20_000n],
            ['L1', 25_000n],
          ],
        ],
      ],
      advance: 0n,
    });
  });

  it('PAY-06: the remainder after every open invoice is advance', () => {
    expect(shape(allocate(120_000n, [INV1, INV2]))).toEqual({
      invoices: [
        ['inv-1', 50_000n, [['L3', 50_000n]]],
        [
          'inv-2',
          50_000n,
          [
            ['L2', 20_000n],
            ['L1', 30_000n],
          ],
        ],
      ],
      advance: 20_000n,
    });
  });

  it('BR-PAY-04: ties on due date are broken by number order, whatever the input order', () => {
    const a = inv('inv-a', 7, '2026-11-05', [charge('A1', 1, 10_000n, 1)]);
    const b = inv('inv-b', 3, '2026-11-05', [charge('B1', 1, 10_000n, 1)]);
    const want = { invoices: [['inv-b', 10_000n, [['B1', 10_000n]]]], advance: 0n };
    expect(shape(allocate(10_000n, [a, b]))).toEqual(want);
    expect(shape(allocate(10_000n, [b, a]))).toEqual(want);
  });

  it('OQ-114: equal priorities within one invoice are broken by line position, so the result is deterministic', () => {
    const x = inv('inv-x', 1, '2026-11-01', [charge('Z', 1, 100n, 1), charge('A', 2, 100n, 1)]);
    expect(shape(allocate(150n, [x]))).toEqual({
      invoices: [
        [
          'inv-x',
          150n,
          [
            ['Z', 100n],
            ['A', 50n],
          ],
        ],
      ],
      advance: 0n,
    });
  });

  it('PAY-06: a fully settled invoice is skipped; a zero payment allocates nothing', () => {
    const paid = inv('inv-p', 1, '2026-10-01', [charge('P1', 1, 500n, 1)], 500n);
    expect(shape(allocate(500n, [paid, INV1]))).toEqual({
      invoices: [['inv-1', 500n, [['L3', 500n]]]],
      advance: 0n,
    });
    expect(shape(allocate(0n, [INV1]))).toEqual({ invoices: [], advance: 0n });
  });

  it('BR-MNY-01: amounts are bigint paise; a negative amount, one beyond 2^53-1, or a number is refused', () => {
    refusedWith(allocate(-1n, [INV1]));
    refusedWith(allocate(2n ** 53n, [INV1]));
    refusedWith(allocate(100 as unknown as bigint, [INV1]));
  });

  it('BR-MNY-01: a negative charge line, a duplicate invoice or a duplicate line is refused', () => {
    refusedWith(allocate(10n, [inv('inv-bad', 1, '2026-11-01', [charge('N', 1, -5n, 1)])]));
    refusedWith(allocate(10n, [INV1, { ...INV1 }]));
    refusedWith(allocate(10n, [INV1, inv('inv-dup', 2, '2026-11-02', [charge('L3', 1, 5n, 1)])]));
  });
});

describe('OQ-114 the invoice-level amount is the truth; the line breakdown is derived', () => {
  it('OQ-114: lines with a priority come first by priority, then lines without one by position (an ad-hoc invoice)', () => {
    const adHoc = inv('inv-h', 1, '2026-11-01', [
      charge('free-2', 1, 300n),
      charge('prio-5', 2, 200n, 5),
      charge('free-1', 3, 100n),
      charge('prio-1', 4, 400n, 1),
    ]);
    expect(shape(allocate(1_000n, [adHoc]))).toEqual({
      invoices: [
        [
          'inv-h',
          1_000n,
          [
            ['prio-1', 400n],
            ['prio-5', 200n],
            ['free-2', 300n],
            ['free-1', 100n],
          ],
        ],
      ],
      advance: 0n,
    });
  });

  it('OQ-114: an opening invoice (lines with no charge head and no priority) is settled by line position', () => {
    const opening = inv('inv-o', 1, '2026-04-01', [charge('O1', 1, 700n), charge('O2', 2, 300n)]);
    expect(shape(allocate(800n, [opening]))).toEqual({
      invoices: [
        [
          'inv-o',
          800n,
          [
            ['O1', 700n],
            ['O2', 100n],
          ],
        ],
      ],
      advance: 0n,
    });
  });

  it('OQ-114: a positive round-off is settled last, after every charge line', () => {
    const x = inv('inv-r', 1, '2026-11-01', [
      charge('C1', 1, 1_000n, 1),
      roundOff('R', 2, 40n),
      charge('C2', 3, 960n, 2),
    ]);
    expect(x.totalMinor).toBe(2_000n);
    expect(shape(allocate(1_980n, [x]))).toEqual({
      invoices: [
        [
          'inv-r',
          1_980n,
          [
            ['C1', 1_000n],
            ['C2', 960n],
            ['R', 20n],
          ],
        ],
      ],
      advance: 0n,
    });
  });

  it('OQ-114: a negative round-off is netted against the last-settled charge; no breakdown entry is ever negative', () => {
    const x = inv('inv-n', 1, '2026-11-01', [
      charge('C1', 1, 1_000n, 1),
      charge('C2', 2, 1_040n, 2),
      roundOff('R', 3, -40n),
    ]);
    expect(x.totalMinor).toBe(2_000n);
    expect(shape(allocate(5_000n, [x]))).toEqual({
      invoices: [
        [
          'inv-n',
          2_000n,
          [
            ['C1', 1_000n],
            ['C2', 1_000n],
          ],
        ],
      ],
      advance: 3_000n,
    });
    const standing = lineStanding(x);
    expect(standing.ok && standing.value.map((l) => [l.lineId, l.dueMinor])).toEqual([
      ['C1', 1_000n],
      ['C2', 1_000n],
      ['R', 0n],
    ]);
  });

  it('OQ-114: an invoice partly settled by advance credit continues where the replay of its settled amount ends', () => {
    // 25,000 already credited: the replay settles L2 (priority 1, 20,000) and 5,000 of L1 (priority 2, 30,000).
    const credited = { ...INV2, settledMinor: 25_000n };
    const standing = lineStanding(credited);
    expect(standing.ok && standing.value.map((l) => [l.lineId, l.settledMinor, l.openMinor])).toEqual([
      ['L2', 20_000n, 0n],
      ['L1', 5_000n, 25_000n],
    ]);
    expect(shape(allocate(30_000n, [credited]))).toEqual({
      invoices: [['inv-2', 25_000n, [['L1', 25_000n]]]],
      advance: 5_000n,
    });
  });

  it('OQ-114: the invoice-level allocation never exceeds the open amount and its breakdown sums to it', () => {
    const x = inv(
      'inv-s',
      1,
      '2026-11-01',
      [charge('A', 1, 333n, 2), charge('B', 2, 667n, 1), roundOff('R', 3, -1n)],
      400n,
    );
    const r = allocate(10_000n, [x]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [only] = r.value.invoices;
    expect(only?.amountMinor).toBe(599n);
    expect(only?.lines.reduce((s, l) => s + l.amountMinor, 0n)).toBe(599n);
    expect(r.value.advanceMinor).toBe(10_000n - 599n);
  });

  it('OQ-114: lines that do not sum to the total, a settled amount beyond the total, or two round-off lines are refused', () => {
    refusedWith(allocate(1n, [{ ...INV1, totalMinor: 49_999n }]));
    refusedWith(allocate(1n, [{ ...INV1, settledMinor: 50_001n }]));
    refusedWith(allocate(1n, [{ ...INV1, settledMinor: -1n }]));
    refusedWith(
      allocate(1n, [
        inv('inv-rr', 1, '2026-11-01', [charge('C', 1, 100n, 1), roundOff('R1', 2, 1n), roundOff('R2', 3, 1n)]),
      ]),
    );
  });
});

describe('PAY-06 manual allocation validation (at invoice level, OQ-114)', () => {
  const invoices = [INV1, INV2];
  const manual = (amountMinor: bigint, requested: { invoiceId: string; amountMinor: bigint }[]) =>
    validateManualAllocation({ amountMinor, invoices, requested });

  it('PAY-06: a manual allocation within each invoice and within the payment is accepted; the rest is advance', () => {
    const r = manual(40_000n, [
      { invoiceId: 'inv-2', amountMinor: 10_000n },
      { invoiceId: 'inv-1', amountMinor: 25_000n },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(flat(r.value)).toEqual({
        invoices: [
          ['inv-2', 10_000n, [['L2', 10_000n]]],
          ['inv-1', 25_000n, [['L3', 25_000n]]],
        ],
        advance: 5_000n,
      });
  });

  it('PAY-06: an invoice may not receive more than its open amount', () => {
    refusedWith(manual(100_000n, [{ invoiceId: 'inv-2', amountMinor: 50_001n }]));
    const credited = { ...INV2, settledMinor: 25_000n };
    refusedWith(
      validateManualAllocation({
        amountMinor: 100_000n,
        invoices: [credited],
        requested: [{ invoiceId: 'inv-2', amountMinor: 25_001n }],
      }),
    );
  });

  it('PAY-06: the allocations may not total more than the payment', () => {
    refusedWith(
      manual(10_000n, [
        { invoiceId: 'inv-1', amountMinor: 8_000n },
        { invoiceId: 'inv-2', amountMinor: 3_000n },
      ]),
    );
  });

  it.each([
    ['a zero amount', [{ invoiceId: 'inv-1', amountMinor: 0n }]],
    ['a negative amount', [{ invoiceId: 'inv-1', amountMinor: -1n }]],
    ['a number instead of bigint paise', [{ invoiceId: 'inv-1', amountMinor: 1 as unknown as bigint }]],
    ['an unknown invoice', [{ invoiceId: 'inv-none', amountMinor: 1n }]],
    [
      'the same invoice twice',
      [
        { invoiceId: 'inv-1', amountMinor: 1n },
        { invoiceId: 'inv-1', amountMinor: 1n },
      ],
    ],
  ] as const)('PAY-06: manual allocation refuses %s', (_label, requested) => {
    refusedWith(manual(100_000n, [...requested]));
  });
});
