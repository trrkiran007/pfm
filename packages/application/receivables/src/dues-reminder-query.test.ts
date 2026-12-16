import { describe, expect, it } from 'vitest';
import { createDuesReminderQueries } from './dues-reminder-query';
import type { ReceivablesTx, ReceivablesUnitOfWork } from './ports';

/**
 * I7 slice 6 (COM-03, BR-COM-03, OQ-337; I7.md "Contexts and published interfaces": `DuesReminderQuery.openInvoicesDueOn`,
 * `InvoiceReminderStatus.forInvoices`): Receivables' published reads for the dues reminders. The open invoices (posted or
 * partially paid; opening invoices included, OQ-337) of a property due on a set of dates, batched, with ids, the due date and
 * the balance in paise only (no names, no number); and the settlement state of invoices for the send-time re-check. Read-only,
 * one transaction per call under the caller's tenant and property, no row lock. Synthetic values.
 */
const T = '0195f3a0-0000-7000-8000-0000000000aa';
const P = '0195f3a0-0000-7000-8000-0000000000bb';
const OTHER_P = '0195f3a0-0000-7000-8000-0000000000bc';
const ACC = '0195f3a0-0000-7000-8000-0000000000e6';
const MEMBER_ACC = '0195f3a0-0000-7000-8000-0000000000e8';
const UNIT = '0195f3a0-0000-7000-8000-0000000000e7';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000e9';
const INV = (n: number) => `0195f3a0-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`;

interface Inv {
  id: string;
  propertyId: string;
  accountId: string;
  status: string;
  source: string;
  dueDate: string;
  totalMinor: bigint;
  amountPaidMinor: bigint;
  billToMemberId: string | null;
  number: string | null;
}

const invoice = (n: number, over: Partial<Inv> = {}): Inv => ({
  id: INV(n),
  propertyId: P,
  accountId: ACC,
  status: 'posted',
  source: 'recurring',
  dueDate: '2027-01-31',
  totalMinor: 1250000n,
  amountPaidMinor: 0n,
  billToMemberId: MEMBER,
  number: `GM/2026-27/0000${n}`,
  ...over,
});

function harness(rows: Inv[], opts: { withOpenDueOn?: boolean } = {}) {
  const scopes: unknown[] = [];
  const reads: string[] = [];
  const invoices = {
    getMany: async (ids: readonly string[]) => {
      reads.push('invoices.getMany');
      return rows.filter((r) => ids.includes(r.id));
    },
    ...(opts.withOpenDueOn === false
      ? {}
      : {
          openDueOn: async (dates: readonly string[]) => {
            reads.push(`invoices.openDueOn:${[...dates].join(',')}`);
            // The store answers what the partial index holds: open, live invoices of the property in scope.
            return rows.filter(
              (r) => dates.includes(r.dueDate) && (r.status === 'posted' || r.status === 'partially_paid'),
            );
          },
        }),
  };
  const tx = {
    invoices,
    accounts: {
      getMany: async (ids: readonly string[]) => {
        reads.push('accounts.getMany');
        return ids.map((id) =>
          id === MEMBER_ACC ? { id, unitId: null, memberId: MEMBER } : { id, unitId: UNIT, memberId: null },
        );
      },
    },
  } as unknown as ReceivablesTx;
  const uow = {
    run: async <X>(scope: unknown, fn: (t: ReceivablesTx) => Promise<X>) => {
      scopes.push(scope);
      return fn(tx);
    },
  } as unknown as ReceivablesUnitOfWork;
  return { q: createDuesReminderQueries(uow), scopes, reads };
}

describe('COM-03 DuesReminderQuery.openInvoicesDueOn', () => {
  it('COM-03: the open invoices of the property due on the dates asked, with ids, due date and unit only (no name, no number, no amount)', async () => {
    const { q, scopes } = harness([
      invoice(1),
      invoice(2, { status: 'partially_paid', amountPaidMinor: 250000n, dueDate: '2027-01-28' }),
      invoice(3, { status: 'paid', amountPaidMinor: 1250000n }),
      invoice(4, { status: 'cancelled' }),
      invoice(5, { status: 'draft', number: null }),
      invoice(6, { dueDate: '2027-02-01' }),
      invoice(7, { accountId: MEMBER_ACC, source: 'opening', number: null }),
    ]);
    const out = await q.openInvoicesDueOn(T, P, ['2027-01-31', '2027-01-28']);
    // A15 (R44 m4): the published row no longer carries accountId or balanceMinor (Communications used neither).
    expect(out).toEqual([
      { invoiceId: INV(1), billToMemberId: MEMBER, unitId: UNIT, dueDate: '2027-01-31' },
      { invoiceId: INV(2), billToMemberId: MEMBER, unitId: UNIT, dueDate: '2027-01-28' },
      // OQ-337: an opening invoice is a real due and is reminded; a member account has no unit.
      { invoiceId: INV(7), billToMemberId: MEMBER, unitId: null, dueDate: '2027-01-31' },
    ]);
    for (const row of out) expect(Object.keys(row)).not.toContain('number');
    expect(scopes).toEqual([{ tenantId: T, propertyId: P, userId: null }]);
  });

  it('COM-03 / R25 m1: one batched read of the dates (de-duplicated) and one of the accounts; no dates, no transaction', async () => {
    const { q, reads, scopes } = harness([invoice(1), invoice(2, { dueDate: '2027-01-28' })]);
    await q.openInvoicesDueOn(T, P, ['2027-01-31', '2027-01-28', '2027-01-31']);
    expect(reads).toEqual(['invoices.openDueOn:2027-01-31,2027-01-28', 'accounts.getMany']);
    expect(await q.openInvoicesDueOn(T, P, [])).toEqual([]);
    expect(scopes).toHaveLength(1);
  });

  it('NFR-08: a row of another property the store answered is never returned (belt and braces over RLS)', async () => {
    const { q } = harness([invoice(1), invoice(2, { propertyId: OTHER_P })]);
    expect((await q.openInvoicesDueOn(T, P, ['2027-01-31'])).map((r) => r.invoiceId)).toEqual([INV(1)]);
  });

  it('COM-03: a date that is not YYYY-MM-DD is refused before any read', async () => {
    const { q, scopes } = harness([invoice(1)]);
    await expect(q.openInvoicesDueOn(T, P, ['2027-02-30'])).rejects.toThrow(/date/);
    await expect(q.openInvoicesDueOn(T, P, ['31-01-2027'])).rejects.toThrow(/date/);
    expect(scopes).toHaveLength(0);
  });

  it('COM-03: a store without the due-date read fails loudly (never an empty answer that would skip every reminder)', async () => {
    const { q } = harness([invoice(1)], { withOpenDueOn: false });
    await expect(q.openInvoicesDueOn(T, P, ['2027-01-31'])).rejects.toThrow(/openDueOn/);
  });
});

describe('BR-COM-03 InvoiceReminderStatus.forInvoices', () => {
  it('BR-COM-03: the settlement state of each invoice of the property, read now in one batched read; unknown and other properties’ ids are absent', async () => {
    const { q, reads, scopes } = harness([
      invoice(1),
      invoice(2, { status: 'partially_paid' }),
      invoice(3, { status: 'paid' }),
      invoice(4, { status: 'cancelled' }),
      invoice(5, { propertyId: OTHER_P }),
    ]);
    expect(await q.forInvoices(T, P, [INV(1), INV(2), INV(3), INV(4), INV(5), INV(9), INV(1)])).toEqual([
      { invoiceId: INV(1), state: 'posted' },
      { invoiceId: INV(2), state: 'partially_paid' },
      { invoiceId: INV(3), state: 'paid' },
      { invoiceId: INV(4), state: 'cancelled' },
    ]);
    expect(reads).toEqual(['invoices.getMany']);
    expect(scopes).toEqual([{ tenantId: T, propertyId: P, userId: null }]);
    expect(await q.forInvoices(T, P, [])).toEqual([]);
    expect(scopes).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- contract tester additions (I7 slice 6) ---------------------
describe('COM-03 / BR-COM-03 contract tester additions: the published read filters what a store over-answers', () => {
  /** A store that answers too much (as a mis-indexed read would): every row of the property, whatever its state or date. */
  function loose(rows: Inv[]) {
    const tx = {
      invoices: { getMany: async () => rows, openDueOn: async () => rows },
      accounts: { getMany: async (ids: readonly string[]) => ids.map((id) => ({ id, unitId: UNIT, memberId: null })) },
    } as unknown as ReceivablesTx;
    const uow = {
      run: async <X>(_s: unknown, fn: (t: ReceivablesTx) => Promise<X>) => fn(tx),
    } as unknown as ReceivablesUnitOfWork;
    return createDuesReminderQueries(uow);
  }

  it('BR-COM-03 / OQ-337: a draft, paid or cancelled row the store answered is never an open invoice', async () => {
    const q = loose([
      invoice(1),
      invoice(2, { status: 'draft', number: null }),
      invoice(3, { status: 'paid', amountPaidMinor: 1250000n }),
      invoice(4, { status: 'cancelled' }),
      invoice(5, { status: 'partially_paid', amountPaidMinor: 250000n }),
    ]);
    expect((await q.openInvoicesDueOn(T, P, ['2027-01-31'])).map((r) => r.invoiceId)).toEqual([INV(1), INV(5)]);
  });

  it('COM-03: a row due on a date nobody asked is never answered', async () => {
    const q = loose([invoice(1), invoice(2, { dueDate: '2027-01-30' })]);
    expect((await q.openInvoicesDueOn(T, P, ['2027-01-31'])).map((r) => r.invoiceId)).toEqual([INV(1)]);
  });
});

// ---------------------------------------------------------------- I7 slice 6 fix pass (owner ruling R44 m4) -----------------
describe('R44 m4 the published dues reminder row carries what Communications uses, nothing more', () => {
  it('R44 m4 / ADR-0008: a row has exactly the invoice id, the bill-to member, the unit and the due date (no account, no amount)', async () => {
    const { q } = harness([invoice(1)]);
    const [row] = await q.openInvoicesDueOn(T, P, ['2027-01-31']);
    expect(Object.keys(row!).sort()).toEqual(['billToMemberId', 'dueDate', 'invoiceId', 'unitId']);
  });
});
