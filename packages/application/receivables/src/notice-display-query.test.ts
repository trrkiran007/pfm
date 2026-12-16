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

const MEMBER_ACC = '0195f3a0-0000-7000-8000-0000000000e8';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000e9';
const CLUB_RCT = '0195f3a0-0000-7000-8000-0000000000ea';

function harness() {
  const scopes: unknown[] = [];
  /** m1 (R25): every read the query makes, per repository and method (a per-id `get` is an N+1). */
  const reads: string[] = [];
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
  const receiptOf = (id: string) =>
    id === CLUB_RCT
      ? {
          id: CLUB_RCT,
          propertyId: P,
          accountId: MEMBER_ACC,
          number: 'MC/RC/2026-27/000003',
          amountMinor: 295000n,
          issueDate: '2026-12-11',
        }
      : id === RCT
        ? {
            id: RCT,
            propertyId: P,
            accountId: ACC,
            number: 'RC/2026-27/000007',
            amountMinor: 118000n,
            issueDate: '2026-12-11',
          }
        : null;
  const paymentOf = (id: string) =>
    id === PAY ? { id: PAY, propertyId: P, accountId: ACC, amountMinor: 118000n, paymentDate: '2026-12-10' } : null;
  const many =
    <R>(name: string, one: (id: string) => R | null) =>
    async (ids: readonly string[], opts?: { forUpdate?: boolean }) => {
      reads.push(`${name}.getMany${opts?.forUpdate ? ':forUpdate' : ''}`);
      return ids.map(one).filter((r): r is R => r !== null);
    };
  const single =
    <R>(name: string, one: (id: string) => R | null) =>
    async (id: string) => {
      reads.push(`${name}.get`);
      return one(id);
    };
  const invoiceOf = (id: string) => (invoices[id] ?? null) as Record<string, unknown> | null;
  const tx = {
    invoices: { get: single('invoices', invoiceOf), getMany: many('invoices', invoiceOf) },
    receipts: { get: single('receipts', receiptOf), getMany: many('receipts', receiptOf) },
    payments: { get: single('payments', paymentOf), getMany: many('payments', paymentOf) },
    accounts: {
      getMany: async (ids: readonly string[]) =>
        ids.map((id) =>
          id === MEMBER_ACC ? { id, unitId: null, memberId: MEMBER } : { id, unitId: UNIT, memberId: null },
        ),
    },
  } as unknown as ReceivablesTx;
  const uow = {
    run: async <X>(scope: unknown, fn: (t: ReceivablesTx) => Promise<X>) => {
      scopes.push(scope);
      return fn(tx);
    },
  } as unknown as ReceivablesUnitOfWork;
  return { q: createNoticeDisplayQueries(uow), scopes, reads };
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
        accountMemberId: null,
      },
    ]);
    expect(scopes).toEqual([{ tenantId: T, propertyId: P, userId: null }]);
    expect(await q.invoices(T, P, [])).toEqual([]);
    expect(scopes).toHaveLength(1);
  });

  it('COM-01: a receipt shows its number, amount and date; a payment its amount and date; each with the account’s unit', async () => {
    const { q } = harness();
    expect(await q.receipts(T, P, [RCT])).toEqual([
      {
        id: RCT,
        number: 'RC/2026-27/000007',
        amountMinor: '118000',
        date: '2026-12-11',
        unitId: UNIT,
        accountMemberId: null,
      },
    ]);
    expect(await q.payments(T, P, [PAY, INV])).toEqual([
      { id: PAY, amountMinor: '118000', date: '2026-12-10', unitId: UNIT, accountMemberId: null },
    ]);
  });
});

describe('R22 / OQ-369 and R25 m1: the account of a member and batched reads', () => {
  it('R22 / OQ-369: a member account (no unit, a club membership) is named by its member id, so Communications can label it', async () => {
    const { q } = harness();
    expect(await q.receipts(T, P, [CLUB_RCT])).toEqual([
      {
        id: CLUB_RCT,
        number: 'MC/RC/2026-27/000003',
        amountMinor: '295000',
        date: '2026-12-11',
        unitId: null,
        accountMemberId: MEMBER,
      },
    ]);
  });

  it('R25 m1: each call reads its records in one batched read (getMany, no row lock), never one read per id', async () => {
    const { q, reads } = harness();
    await q.invoices(T, P, [INV, DRAFT, FOREIGN]);
    await q.receipts(T, P, [RCT, CLUB_RCT]);
    await q.payments(T, P, [PAY, INV]);
    expect(reads).toEqual(['invoices.getMany', 'receipts.getMany', 'payments.getMany']);
  });
});
