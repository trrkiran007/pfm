import { describe, expect, it } from 'vitest';
import { createAnnouncementAudienceQueries } from './announcement-audience-query';
import type { ReceivablesTx, ReceivablesUnitOfWork } from './ports';

/**
 * I7 slice 7 (COM-04, OQ-327, BR-BIL-06; I7.md "Contexts and published interfaces") and its fix pass (owner ruling R48):
 * Receivables' published read of the defaulters audience of an announcement: the property's billable accounts with an open,
 * numbered invoice (posted or partially paid) at least N days overdue on the property's day, by `is_overdue`, with the account's
 * party (its unit, or its member). Communications resolves each account's bill-to member through Residency (OQ-145). Ids only,
 * ascending by account, keyset-paged; one transaction per call under the caller's tenant and property, no row lock. Synthetic.
 *
 * A15 (R48): this file replaced the bill-to member read (`defaulterMemberIds` over `overdueBillToMembers`); the cutoff, paging,
 * argument and fail-loudly assertions are kept on the new read.
 */
const T = '0195f3a0-0000-7000-8000-0000000000aa';
const P = '0195f3a0-0000-7000-8000-0000000000bb';
const A = (n: number) => `0195f3a0-0000-7000-8000-0000000003${String(n).padStart(2, '0')}`;
const U = (n: number) => `0195f3a0-0000-7000-8000-0000000004${String(n).padStart(2, '0')}`;
const M = (n: number) => `0195f3a0-0000-7000-8000-0000000002${String(n).padStart(2, '0')}`;

function harness(opts: { withRead?: boolean } = {}) {
  const scopes: unknown[] = [];
  const reads: { cutoff: string; after: string | null; limit: number }[] = [];
  const accounts = [
    { accountId: A(1), unitId: U(1), memberId: null },
    { accountId: A(2), unitId: null, memberId: M(2) },
    { accountId: A(3), unitId: U(3), memberId: null },
    { accountId: A(4), unitId: U(4), memberId: null },
    { accountId: A(5), unitId: null, memberId: M(5) },
  ];
  const invoices =
    opts.withRead === false
      ? {}
      : {
          overdueAccounts: async (cutoff: string, after: string | null, limit: number) => {
            reads.push({ cutoff, after, limit });
            return accounts.filter((a) => after === null || a.accountId > after).slice(0, limit);
          },
        };
  const uow = {
    run: async <X>(scope: unknown, fn: (t: ReceivablesTx) => Promise<X>) => {
      scopes.push(scope);
      return fn({ invoices } as unknown as ReceivablesTx);
    },
  } as unknown as ReceivablesUnitOfWork;
  return { q: createAnnouncementAudienceQueries(uow), scopes, reads };
}

const base = { tenantId: T, propertyId: P, today: '2026-12-14', minDaysOverdue: 1, after: null, limit: 10 };

describe('COM-04 / OQ-327 / R48 DefaulterAudienceQuery.defaulterAccounts', () => {
  it('BR-BIL-06: the cutoff is the property day minus the minimum days (1 day overdue is due yesterday or earlier)', async () => {
    const { q, reads, scopes } = harness();
    await q.defaulterAccounts(base);
    await q.defaulterAccounts({ ...base, minDaysOverdue: 30 });
    expect(reads.map((r) => r.cutoff)).toEqual(['2026-12-13', '2026-11-14']);
    expect(scopes).toEqual([
      { tenantId: T, propertyId: P, userId: null },
      { tenantId: T, propertyId: P, userId: null },
    ]);
  });

  it('R48: each overdue account with its party (a unit account its unit, a member account its member), ids only', async () => {
    const { q } = harness();
    const page = await q.defaulterAccounts({ ...base, limit: 2 });
    expect(page).toEqual({
      items: [
        { accountId: A(1), unitId: U(1), memberId: null },
        { accountId: A(2), unitId: null, memberId: M(2) },
      ],
      next: A(2),
    });
  });

  it('COM-04: keyset pages of accounts with the next cursor (one more row read to know)', async () => {
    const { q, reads } = harness();
    const p3 = await q.defaulterAccounts({ ...base, after: A(4), limit: 2 });
    expect(p3).toEqual({ items: [{ accountId: A(5), unitId: null, memberId: M(5) }], next: null });
    expect(reads.map((r) => r.limit)).toEqual([3]);
  });

  it('COM-04: a bad day, minimum or limit is a TypeError or RangeError before any transaction', async () => {
    const { q, scopes } = harness();
    await expect(q.defaulterAccounts({ ...base, today: '14-12-2026' })).rejects.toBeInstanceOf(TypeError);
    await expect(q.defaulterAccounts({ ...base, minDaysOverdue: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(q.defaulterAccounts({ ...base, limit: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(q.defaulterAccounts({ ...base, limit: 5001 })).rejects.toBeInstanceOf(RangeError);
    expect(scopes).toEqual([]);
  });

  it('R44 m3 pattern: a store without the read fails loudly, never answering an empty audience', async () => {
    const { q } = harness({ withRead: false });
    await expect(q.defaulterAccounts(base)).rejects.toThrow('overdueAccounts');
  });
});
