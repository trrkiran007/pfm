import { describe, expect, it } from 'vitest';
import { parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import { allocate, validateManualAllocation, type OpenInvoice } from './allocation';

/**
 * BR-PAY-04 and PAY-06: oldest due date first; within an invoice, charge-head priority; ties by invoice number order. The
 * remainder is advance. Manual allocation: positive amounts, each at most the line's open amount, total at most the payment.
 * Integer paise only. Synthetic ids and numbers only.
 */
const d = (s: string): LocalDate => parseLocalDate(s);

const inv = (
  invoiceId: string,
  invoiceNumber: string,
  dueDate: string,
  lines: { lineId: string; chargeHeadId?: string; priority: number; openMinor: number }[],
): OpenInvoice => ({
  invoiceId,
  invoiceNumber,
  dueDate: d(dueDate),
  lines: lines.map((l) => ({ chargeHeadId: `ch-${l.lineId}`, ...l })),
});

const INV1 = inv('inv-1', 'PS-2026-0001', '2026-11-01', [{ lineId: 'L3', priority: 1, openMinor: 50_000 }]);
const INV2 = inv('inv-2', 'PS-2026-0002', '2026-11-05', [
  { lineId: 'L1', chargeHeadId: 'maintenance', priority: 2, openMinor: 30_000 },
  { lineId: 'L2', chargeHeadId: 'sinking', priority: 1, openMinor: 20_000 },
]);

const pairs = (r: ReturnType<typeof allocate>) => {
  if (!r.ok) throw new Error(`expected an allocation, got ${r.error.code}`);
  return { allocations: r.value.allocations.map((a) => [a.lineId, a.amountMinor]), advance: r.value.advanceMinor };
};

describe('BR-PAY-04 oldest due date first, then charge-head priority within an invoice', () => {
  it('BR-PAY-04: a payment that covers the oldest invoice and part of the next pays the oldest first and the next by priority', () => {
    expect(pairs(allocate(60_000, [INV2, INV1]))).toEqual({
      allocations: [
        ['L3', 50_000],
        ['L2', 10_000],
      ],
      advance: 0,
    });
  });

  it('PAY-06: within an invoice the lower priority number is allocated first (L2 before L1)', () => {
    expect(pairs(allocate(45_000, [INV2]))).toEqual({
      allocations: [
        ['L2', 20_000],
        ['L1', 25_000],
      ],
      advance: 0,
    });
  });

  it('PAY-06: the remainder after every open line is advance', () => {
    expect(pairs(allocate(120_000, [INV1, INV2]))).toEqual({
      allocations: [
        ['L3', 50_000],
        ['L2', 20_000],
        ['L1', 30_000],
      ],
      advance: 20_000,
    });
  });

  it('BR-PAY-04: ties on due date are broken by invoice number order, whatever the input order', () => {
    const a = inv('inv-a', 'PS-2026-0007', '2026-11-05', [{ lineId: 'A1', priority: 1, openMinor: 10_000 }]);
    const b = inv('inv-b', 'PS-2026-0003', '2026-11-05', [{ lineId: 'B1', priority: 1, openMinor: 10_000 }]);
    expect(pairs(allocate(10_000, [a, b]))).toEqual({ allocations: [['B1', 10_000]], advance: 0 });
    expect(pairs(allocate(10_000, [b, a]))).toEqual({ allocations: [['B1', 10_000]], advance: 0 });
  });

  it('BR-PAY-04: equal priorities within one invoice are broken by line id, so the result is deterministic', () => {
    const x = inv('inv-x', 'PS-1', '2026-11-01', [
      { lineId: 'Z', priority: 1, openMinor: 100 },
      { lineId: 'A', priority: 1, openMinor: 100 },
    ]);
    expect(pairs(allocate(150, [x]))).toEqual({
      allocations: [
        ['A', 100],
        ['Z', 50],
      ],
      advance: 0,
    });
  });

  it('PAY-06: a line with nothing open is skipped; a zero payment allocates nothing', () => {
    const paid = inv('inv-p', 'PS-3', '2026-11-01', [{ lineId: 'P1', priority: 1, openMinor: 0 }]);
    expect(pairs(allocate(500, [paid, INV1]))).toEqual({ allocations: [['L3', 500]], advance: 0 });
    expect(pairs(allocate(0, [INV1]))).toEqual({ allocations: [], advance: 0 });
  });

  it('BR-MNY-01: amounts are integer paise; a fraction or a negative amount is refused', () => {
    for (const amount of [-1, 1.5, Number.NaN, 2 ** 53]) {
      const r = allocate(amount, [INV1]);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('BR-MNY-01: a line with a negative open amount, or a duplicate invoice, is refused', () => {
    const bad = inv('inv-bad', 'PS-9', '2026-11-01', [{ lineId: 'N', priority: 1, openMinor: -5 }]);
    expect(allocate(10, [bad]).ok).toBe(false);
    expect(allocate(10, [INV1, { ...INV1 }]).ok).toBe(false);
  });
});

describe('PAY-06 manual allocation validation', () => {
  const lines = [INV1, INV2];
  const manual = (amountMinor: number, requested: { invoiceId: string; lineId: string; amountMinor: number }[]) =>
    validateManualAllocation({ amountMinor, invoices: lines, requested });

  it('PAY-06: a manual allocation within each line and within the payment is accepted; the rest is advance', () => {
    const r = manual(40_000, [
      { invoiceId: 'inv-2', lineId: 'L1', amountMinor: 10_000 },
      { invoiceId: 'inv-1', lineId: 'L3', amountMinor: 25_000 },
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.allocations.map((a) => [a.lineId, a.amountMinor])).toEqual([
        ['L1', 10_000],
        ['L3', 25_000],
      ]);
      expect(r.value.advanceMinor).toBe(5_000);
    }
  });

  it('PAY-06: a line may not receive more than its open amount', () => {
    const r = manual(100_000, [{ invoiceId: 'inv-2', lineId: 'L2', amountMinor: 20_001 }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });

  it('PAY-06: the allocations may not total more than the payment', () => {
    const r = manual(10_000, [
      { invoiceId: 'inv-1', lineId: 'L3', amountMinor: 8_000 },
      { invoiceId: 'inv-2', lineId: 'L1', amountMinor: 3_000 },
    ]);
    expect(r.ok).toBe(false);
  });

  it.each([
    ['a zero amount', [{ invoiceId: 'inv-1', lineId: 'L3', amountMinor: 0 }]],
    ['a negative amount', [{ invoiceId: 'inv-1', lineId: 'L3', amountMinor: -1 }]],
    ['a fraction', [{ invoiceId: 'inv-1', lineId: 'L3', amountMinor: 1.25 }]],
    ['an unknown line', [{ invoiceId: 'inv-1', lineId: 'NOPE', amountMinor: 1 }]],
    ['a line of another invoice', [{ invoiceId: 'inv-1', lineId: 'L1', amountMinor: 1 }]],
    [
      'the same line twice',
      [
        { invoiceId: 'inv-1', lineId: 'L3', amountMinor: 1 },
        { invoiceId: 'inv-1', lineId: 'L3', amountMinor: 1 },
      ],
    ],
  ] as const)('PAY-06: manual allocation refuses %s', (_label, requested) => {
    const r = manual(
      100_000,
      requested.map((x) => ({ ...x })),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VALIDATION_FAILED');
  });
});
