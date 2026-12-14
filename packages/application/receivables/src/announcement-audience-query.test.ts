import { describe, expect, it } from 'vitest';
import { createAnnouncementAudienceQueries } from './announcement-audience-query';
import type { ReceivablesTx, ReceivablesUnitOfWork } from './ports';

/**
 * I7 slice 7 (COM-04, OQ-327, BR-BIL-06; I7.md "Contexts and published interfaces"): Receivables' published read of the defaulters
 * audience of an announcement: the bill-to members of the property's open invoices (posted or partially paid) at least N days
 * overdue on the property's day, by `is_overdue`. Ids only, de-duplicated, ascending, keyset-paged; one transaction per call
 * under the caller's tenant and property, no row lock. Synthetic values.
 */
const T = '0195f3a0-0000-7000-8000-0000000000aa';
const P = '0195f3a0-0000-7000-8000-0000000000bb';
const M = (n: number) => `0195f3a0-0000-7000-8000-0000000002${String(n).padStart(2, '0')}`;

function harness(opts: { withRead?: boolean } = {}) {
  const scopes: unknown[] = [];
  const reads: { cutoff: string; after: string | null; limit: number }[] = [];
  const members = [M(1), M(2), M(3), M(4), M(5)];
  const invoices =
    opts.withRead === false
      ? {}
      : {
          overdueBillToMembers: async (cutoff: string, after: string | null, limit: number) => {
            reads.push({ cutoff, after, limit });
            return members.filter((m) => after === null || m > after).slice(0, limit);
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

describe('COM-04 / OQ-327 DefaulterAudienceQuery.defaulterMemberIds', () => {
  it('BR-BIL-06: the cutoff is the property day minus the minimum days (1 day overdue is due yesterday or earlier)', async () => {
    const { q, reads, scopes } = harness();
    await q.defaulterMemberIds({
      tenantId: T,
      propertyId: P,
      today: '2026-12-14',
      minDaysOverdue: 1,
      after: null,
      limit: 10,
    });
    await q.defaulterMemberIds({
      tenantId: T,
      propertyId: P,
      today: '2026-12-14',
      minDaysOverdue: 30,
      after: null,
      limit: 10,
    });
    expect(reads.map((r) => r.cutoff)).toEqual(['2026-12-13', '2026-11-14']);
    expect(scopes).toEqual([
      { tenantId: T, propertyId: P, userId: null },
      { tenantId: T, propertyId: P, userId: null },
    ]);
  });

  it('COM-04: keyset pages of member ids with the next cursor (one more row read to know)', async () => {
    const { q, reads } = harness();
    const p1 = await q.defaulterMemberIds({
      tenantId: T,
      propertyId: P,
      today: '2026-12-14',
      minDaysOverdue: 1,
      after: null,
      limit: 2,
    });
    expect(p1).toEqual({ items: [M(1), M(2)], next: M(2) });
    const p3 = await q.defaulterMemberIds({
      tenantId: T,
      propertyId: P,
      today: '2026-12-14',
      minDaysOverdue: 1,
      after: M(4),
      limit: 2,
    });
    expect(p3).toEqual({ items: [M(5)], next: null });
    expect(reads.map((r) => r.limit)).toEqual([3, 3]);
  });

  it('COM-04: a bad day, minimum or limit is a TypeError or RangeError before any transaction', async () => {
    const { q, scopes } = harness();
    const base = { tenantId: T, propertyId: P, today: '2026-12-14', minDaysOverdue: 1, after: null, limit: 10 };
    await expect(q.defaulterMemberIds({ ...base, today: '14-12-2026' })).rejects.toBeInstanceOf(TypeError);
    await expect(q.defaulterMemberIds({ ...base, minDaysOverdue: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(q.defaulterMemberIds({ ...base, limit: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(q.defaulterMemberIds({ ...base, limit: 5001 })).rejects.toBeInstanceOf(RangeError);
    expect(scopes).toEqual([]);
  });

  it('R44 m3 pattern: a store without the read fails loudly, never answering an empty audience', async () => {
    const { q } = harness({ withRead: false });
    await expect(
      q.defaulterMemberIds({
        tenantId: T,
        propertyId: P,
        today: '2026-12-14',
        minDaysOverdue: 1,
        after: null,
        limit: 10,
      }),
    ).rejects.toThrow('overdueBillToMembers');
  });
});
