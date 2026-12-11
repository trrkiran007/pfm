import { describe, expect, it } from 'vitest';
import { createNoticeDisplayQueries } from './notice-display-query';
import type { ReceivablesTx, ReceivablesUnitOfWork } from './ports';

/**
 * I7 slice 3 (COM-01, COM-05 merge fields; ADR-0018): Receivables' published read of what a notice shows about an invoice, a
 * receipt or a payment: the display number (ADR-0008: a display field, never a key), amounts in paise, dates and the unit. Records
 * of another property, drafts and unknown ids are absent. One transaction per call. Synthetic values.
 */
const T = '0195f3a0-0000-7000-8000-0000000000aa';
const P = '0195f3a0-0000-7000-8000-0000000000bb';
const OTHER_P = '0195f3a0-0000-7000-8000-0000000000bc';
const INV = '0195f3a0-0000-7000-8000-0000000000e1';
const DRAFT = '0195f3a0-0000-7000-8000-0000000000e2';
const FOREIGN = '0195f3a0-0000-7000-8000-0000000000e3';
const RCT = '0195f3a0-0000-7000-8000-0000000000e4';
const PAY = '0195f3a0-0000-7000-8000-0000000000e5';
const ACC = '0195f3a0-0000-7000-8000-0000000000e6';
const UNIT = '0195f3a0-0000-7000-8000-0000000000e7';

function harness() {
  const scopes: unknown[] = [];
  const invoices: Record<string, unknown> = {
    [INV]: {
      id: INV,
      propertyId: P,
      accountId: ACC,
      number: 'GM/2026-27/000042',
      status: 'posted',
      totalMinor: 1250000n,
      amountPaidMinor: 250000n,
      dueDate: '2026-12-15',
    },
    [DRAFT]: {
      id: DRAFT,
      propertyId: P,
      accountId: ACC,
      number: null,
      status: 'draft',
      totalMinor: 1n,
      amountPaidMinor: 0n,
      dueDate: '2026-12-15',
    },
    [FOREIGN]: {
      id: FOREIGN,
      propertyId: OTHER_P,
      accountId: ACC,
      number: 'X/1',
      status: 'posted',
      totalMinor: 1n,
      amountPaidMinor: 0n,
      dueDate: '2026-12-15',
    },
  };
  const tx = {
    invoices: { get: async (id: string) => invoices[id] ?? null },
    receipts: {
      get: async (id: string) =>
        id === RCT
          ? {
              id: RCT,
              propertyId: P,
              accountId: ACC,
              number: 'RC/2026-27/000007',
              amountMinor: 118000n,
              issueDate: '2026-12-11',
            }
          : null,
    },
    payments: {
      get: async (id: string) =>
        id === PAY ? { id: PAY, propertyId: P, accountId: ACC, amountMinor: 118000n, paymentDate: '2026-12-10' } : null,
    },
    accounts: { getMany: async (ids: readonly string[]) => ids.map((id) => ({ id, unitId: UNIT, memberId: null })) },
  } as unknown as ReceivablesTx;
  const uow = {
    run: async <X>(scope: unknown, fn: (t: ReceivablesTx) => Promise<X>) => {
      scopes.push(scope);
      return fn(tx);
    },
  } as unknown as ReceivablesUnitOfWork;
  return { q: createNoticeDisplayQueries(uow), scopes };
}

describe('COM-01 notice display facts (receivables published query)', () => {
  it('COM-01: an invoice shows its number, total, balance, due date and unit; a draft or another property’s invoice is absent', async () => {
    const { q, scopes } = harness();
    expect(await q.invoices(T, P, [INV, DRAFT, FOREIGN, INV])).toEqual([
      {
        id: INV,
        number: 'GM/2026-27/000042',
        totalMinor: '1250000',
        balanceMinor: '1000000',
        dueDate: '2026-12-15',
        unitId: UNIT,
      },
    ]);
    expect(scopes).toEqual([{ tenantId: T, propertyId: P, userId: null }]);
    expect(await q.invoices(T, P, [])).toEqual([]);
    expect(scopes).toHaveLength(1);
  });

  it('COM-01: a receipt shows its number, amount and date; a payment its amount and date; each with the account’s unit', async () => {
    const { q } = harness();
    expect(await q.receipts(T, P, [RCT])).toEqual([
      { id: RCT, number: 'RC/2026-27/000007', amountMinor: '118000', date: '2026-12-11', unitId: UNIT },
    ]);
    expect(await q.payments(T, P, [PAY, INV])).toEqual([
      { id: PAY, amountMinor: '118000', date: '2026-12-10', unitId: UNIT },
    ]);
  });
});
