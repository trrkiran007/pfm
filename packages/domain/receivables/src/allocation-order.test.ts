import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import { allocate, allocationOrder, inAllocationOrder, type AllocationInvoice } from './allocation';

/**
 * I5 slice 8 fix pass (architect m3, BR-PAY-04, PAY-06, API-04): the allocation preview shows the open invoices in the order the
 * allocation reads them. That order is the domain's own (oldest due date, then number order, then id), exported once, so the
 * application never keeps a second copy of it. Synthetic ids only.
 */
const inv = (invoiceId: string, dueDate: string, numberOrder: number, totalMinor = 1000n): AllocationInvoice => ({
  invoiceId,
  numberOrder,
  dueDate: parseLocalDate(dueDate),
  totalMinor,
  settledMinor: 0n,
  lines: [{ lineId: `${invoiceId}-l1`, kind: 'charge', position: 1, priority: null, amountMinor: totalMinor }],
});

describe('BR-PAY-04 the allocation order is the domain’s', () => {
  const invoices = [
    inv('c', '2026-05-01', 1),
    inv('b', '2026-04-01', 2),
    inv('a', '2026-04-01', 2),
    inv('d', '2026-04-01', 1),
  ];

  it('BR-PAY-04: oldest due date first, then number order, then id; the input is not changed', () => {
    expect(inAllocationOrder(invoices).map((x) => x.invoiceId)).toEqual(['d', 'a', 'b', 'c']);
    expect(invoices.map((x) => x.invoiceId)).toEqual(['c', 'b', 'a', 'd']);
    expect([...invoices].sort(allocationOrder).map((x) => x.invoiceId)).toEqual(['d', 'a', 'b', 'c']);
  });

  it('BR-PAY-04 / PAY-06: allocate fills the invoices in exactly that order', () => {
    const result = allocate(2500n, invoices);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.invoices.map((x) => [x.invoiceId, x.amountMinor])).toEqual([
      ['d', 1000n],
      ['a', 1000n],
      ['b', 500n],
    ]);
    expect(result.value.invoices.map((x) => x.invoiceId)).toEqual(
      inAllocationOrder(invoices)
        .map((x) => x.invoiceId)
        .slice(0, 3),
    );
  });
});
