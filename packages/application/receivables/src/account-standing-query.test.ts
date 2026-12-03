import { parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import type { StandingInvoice } from '@propsquare/domain-receivables';
import { describe, expect, it } from 'vitest';
import { AccountStandingQuery } from './public';
import type { AccountParty, ReceivablesDeps, ReceivablesScope, ReceivablesTx, StandingRow } from './ports';

/**
 * I6 slice 7 application (BR-BKG-06, AMN-05, OQ-20, OQ-219, ADR-0005, ADR-0011 ruling 2): Receivables' published, read-only and
 * batched AccountStanding query. Per account: the oldest overdue due date, the days since it and the overdue amount (paise), from
 * `isOverdue` on the caller's property-local `today`. `forAccounts` names accounts by id; `forParties` names them by party (the unit
 * of a unit account, the member of a member account; OQ-20), the way Bookings knows a booking's account. Both are one transaction
 * and one statement for the whole batch, never one per account (no N+1); nothing is written. An account with nothing overdue is a
 * standing of zero; an unknown id (another tenant's or property's) is answered nothing; a party without an account is a standing of
 * zero with no account. Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const PROPERTY = '0195f3a0-0000-7000-8000-000000000002';
const A1 = '0195f3a0-0000-7000-8000-0000000007a1';
const A2 = '0195f3a0-0000-7000-8000-0000000007a2';
const A3 = '0195f3a0-0000-7000-8000-0000000007a3';
const UNIT = '0195f3a0-0000-7000-8000-0000000007d1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000007b1';
const NO_ACCOUNT_UNIT = '0195f3a0-0000-7000-8000-0000000007d9';
const TODAY = parseLocalDate('2026-12-03');
const d = (s: string): LocalDate => parseLocalDate(s);
const inv = (due: string, status: StandingInvoice['status'], total = 118_000n, paid = 0n): StandingInvoice => ({
  dueDate: d(due),
  status,
  totalMinor: total,
  amountPaidMinor: paid,
});

interface Probe {
  runs: ReceivablesScope[];
  reads: { accountIds: readonly string[]; parties: readonly AccountParty[]; today: string }[];
  open: boolean;
}

/** The stored accounts with the open invoices the repository would answer (posted or partially paid, due before today). */
const STORE: StandingRow[] = [
  {
    accountId: A1,
    unitId: UNIT,
    memberId: null,
    invoices: [inv('2026-09-30', 'posted'), inv('2026-11-20', 'partially_paid', 100_000n, 40_000n)],
  },
  { accountId: A2, unitId: null, memberId: MEMBER, invoices: [] },
  // A row the SQL would not answer, kept to prove the domain rule re-checks every invoice (paid and not yet due).
  {
    accountId: A3,
    unitId: null,
    memberId: null,
    invoices: [inv('2026-08-01', 'paid', 1n, 1n), inv('2026-12-03', 'posted')],
  },
];

function deps(probe: Probe): ReceivablesDeps {
  const tx = {
    accounts: {
      standingOf: async (keys: { accountIds: readonly string[]; parties: readonly AccountParty[] }, today: string) => {
        if (!probe.open) throw new Error('read outside the transaction');
        probe.reads.push({ accountIds: [...keys.accountIds], parties: [...keys.parties], today });
        return STORE.filter(
          (r) =>
            keys.accountIds.includes(r.accountId) ||
            keys.parties.some((p) => (p.kind === 'unit' ? r.unitId === p.id : r.memberId === p.id)),
        );
      },
    },
  };
  // Read-only: any other repository reached from the query fails the test.
  const guarded = new Proxy(tx, {
    get(target, key: string) {
      if (key in target) return target[key as keyof typeof target];
      throw new Error(`the standing query reached tx.${key}`);
    },
  }) as unknown as ReceivablesTx;
  return {
    uow: {
      run: async <T>(scope: ReceivablesScope, fn: (t: ReceivablesTx) => Promise<T>): Promise<T> => {
        probe.runs.push(scope);
        probe.open = true;
        try {
          return await fn(guarded);
        } finally {
          probe.open = false;
        }
      },
    },
    clock: { now: () => new Date('2026-12-03T06:00:00Z') },
  } as unknown as ReceivablesDeps;
}

const newProbe = (): Probe => ({ runs: [], reads: [], open: false });

describe('BR-BKG-06 / OQ-219 AccountStandingQuery.forAccounts (batched by account ids)', () => {
  it('BR-BKG-06: the oldest overdue due date, days and overdue amount per account, from isOverdue on today', async () => {
    const probe = newProbe();
    const out = await new AccountStandingQuery(deps(probe)).forAccounts({
      tenantId: TENANT,
      propertyId: PROPERTY,
      accountIds: [A1, A2],
      today: TODAY,
    });
    expect(out).toEqual([
      { accountId: A1, oldestOverdueDueDate: '2026-09-30', daysOverdue: 64, overdueMinor: 178_000n },
      { accountId: A2, oldestOverdueDueDate: null, daysOverdue: 0, overdueMinor: 0n },
    ]);
  });

  it('BR-BKG-06 / ADR-0005: one transaction and one read for the batch, scoped to the tenant and property, nothing written', async () => {
    const probe = newProbe();
    await new AccountStandingQuery(deps(probe)).forAccounts({
      tenantId: TENANT,
      propertyId: PROPERTY,
      accountIds: [A1, A2, A3],
      today: TODAY,
    });
    expect(probe.runs).toEqual([{ tenantId: TENANT, propertyId: PROPERTY, userId: null }]);
    expect(probe.reads).toEqual([{ accountIds: [A1, A2, A3], parties: [], today: '2026-12-03' }]);
  });

  it('ADR-0011 ruling 2: a paid invoice and one due today are not overdue, whatever a repository answers', async () => {
    const out = await new AccountStandingQuery(deps(newProbe())).forAccounts({
      tenantId: TENANT,
      propertyId: PROPERTY,
      accountIds: [A3],
      today: TODAY,
    });
    expect(out).toEqual([{ accountId: A3, oldestOverdueDueDate: null, daysOverdue: 0, overdueMinor: 0n }]);
  });

  it('NFR-08: an id the property does not hold (another tenant or property) is answered nothing; an empty batch reads nothing', async () => {
    const probe = newProbe();
    const q = new AccountStandingQuery(deps(probe));
    expect(
      await q.forAccounts({
        tenantId: TENANT,
        propertyId: PROPERTY,
        accountIds: ['0195f3a0-0000-7000-8000-0000000007ff'],
        today: TODAY,
      }),
    ).toEqual([]);
    expect(await q.forAccounts({ tenantId: TENANT, propertyId: PROPERTY, accountIds: [], today: TODAY })).toEqual([]);
    expect(probe.runs.length).toBe(1);
  });

  it('BR-BKG-06: a malformed id is never sent to the database; a malformed today is refused', async () => {
    const probe = newProbe();
    const q = new AccountStandingQuery(deps(probe));
    expect(await q.forAccounts({ tenantId: TENANT, propertyId: PROPERTY, accountIds: ['nope'], today: TODAY })).toEqual(
      [],
    );
    expect(probe.reads).toEqual([]);
    await expect(
      q.forAccounts({ tenantId: TENANT, propertyId: PROPERTY, accountIds: [A1], today: '2026-13-40' as LocalDate }),
    ).rejects.toThrow();
  });
});

describe('BR-BKG-06 / OQ-20 AccountStandingQuery.forParties (the booking account by its party)', () => {
  it('OQ-20: a unit names its unit account, a member its member account; answers follow the parties, one read', async () => {
    const probe = newProbe();
    const parties: AccountParty[] = [
      { kind: 'member', id: MEMBER },
      { kind: 'unit', id: UNIT },
      { kind: 'unit', id: NO_ACCOUNT_UNIT },
    ];
    const out = await new AccountStandingQuery(deps(probe)).forParties({
      tenantId: TENANT,
      propertyId: PROPERTY,
      parties,
      today: TODAY,
    });
    expect(out).toEqual([
      { party: parties[0], accountId: A2, oldestOverdueDueDate: null, daysOverdue: 0, overdueMinor: 0n },
      { party: parties[1], accountId: A1, oldestOverdueDueDate: '2026-09-30', daysOverdue: 64, overdueMinor: 178_000n },
      // A party with no account yet (no posting, OQ-64) owes nothing.
      { party: parties[2], accountId: null, oldestOverdueDueDate: null, daysOverdue: 0, overdueMinor: 0n },
    ]);
    expect(probe.reads).toEqual([{ accountIds: [], parties, today: '2026-12-03' }]);
    expect(probe.runs.length).toBe(1);
  });
});
