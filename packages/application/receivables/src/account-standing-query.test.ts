import { parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import type { StandingInvoice } from '@propsquare/domain-receivables';
import { describe, expect, it } from 'vitest';
import { AccountStandingQuery } from './public';
import type { AccountParty, ReceivablesDeps, ReceivablesScope, ReceivablesTx, StandingRow } from './ports';

/**
 * I6 slice 7 application (BR-BKG-06, AMN-05, OQ-20, OQ-219, ADR-0005, ADR-0011 ruling 2): Receivables' published, read-only and
 * batched AccountStanding query. Per party (the unit of a unit account, the member of a member account; OQ-20, the way Bookings
 * knows a booking's account): its account and the due date of its oldest invoice `isOverdue` marks on the caller's property-local
 * `today`. Fix F9: only what its one caller (Bookings) uses: no amounts, no days (the domain of Bookings counts them), no lookup
 * by account id. Fix F3: one read-only transaction and one statement for the whole batch, never one per account (no N+1),
 * bounded by the caller's statement timeout; nothing is written. A party without an account (or another tenant's or property's)
 * owes nothing. Synthetic values.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const PROPERTY = '0195f3a0-0000-7000-8000-000000000002';
const A1 = '0195f3a0-0000-7000-8000-0000000007a1';
const A2 = '0195f3a0-0000-7000-8000-0000000007a2';
const A3 = '0195f3a0-0000-7000-8000-0000000007a3';
const UNIT = '0195f3a0-0000-7000-8000-0000000007d1';
const MEMBER = '0195f3a0-0000-7000-8000-0000000007b1';
const NO_ACCOUNT_UNIT = '0195f3a0-0000-7000-8000-0000000007d9';
const A3_UNIT = '0195f3a0-0000-7000-8000-0000000007d3';
const TODAY = parseLocalDate('2026-12-03');
const d = (s: string): LocalDate => parseLocalDate(s);
const inv = (due: string, status: StandingInvoice['status'], total = 118_000n, paid = 0n): StandingInvoice => ({
  dueDate: d(due),
  status,
  totalMinor: total,
  amountPaidMinor: paid,
});

interface Probe {
  /** Read-only transactions opened (F3); `run` (a read-write transaction) fails the test. */
  snapshots: ReceivablesScope[];
  reads: { parties: readonly AccountParty[]; today: string; timeoutMs: number }[];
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
    unitId: A3_UNIT,
    memberId: null,
    invoices: [inv('2026-08-01', 'paid', 1n, 1n), inv('2026-12-03', 'posted')],
  },
];

function deps(probe: Probe): ReceivablesDeps {
  const tx = {
    accounts: {
      standingOf: async (parties: readonly AccountParty[], today: string, opts: { timeoutMs: number }) => {
        if (!probe.open) throw new Error('read outside the transaction');
        probe.reads.push({ parties: [...parties], today, timeoutMs: opts.timeoutMs });
        return STORE.filter((r) => parties.some((p) => (p.kind === 'unit' ? r.unitId === p.id : r.memberId === p.id)));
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
      run: async () => {
        throw new Error('the standing query opened a read-write transaction');
      },
      snapshot: async <T>(scope: ReceivablesScope, fn: (t: ReceivablesTx) => Promise<T>): Promise<T> => {
        probe.snapshots.push(scope);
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

const newProbe = (): Probe => ({ snapshots: [], reads: [], open: false });
const ask = (probe: Probe, parties: AccountParty[], over: Record<string, unknown> = {}) =>
  new AccountStandingQuery(deps(probe)).forParties({
    tenantId: TENANT,
    propertyId: PROPERTY,
    parties,
    today: TODAY,
    statementTimeoutMs: 1_800,
    ...over,
  } as never);

describe('BR-BKG-06 / OQ-20 AccountStandingQuery.forParties (the booking account by its party)', () => {
  it('OQ-20 / F9: a unit names its unit account, a member its member account; answers follow the parties with the oldest overdue due date only', async () => {
    const probe = newProbe();
    const parties: AccountParty[] = [
      { kind: 'member', id: MEMBER },
      { kind: 'unit', id: UNIT },
      { kind: 'unit', id: NO_ACCOUNT_UNIT },
    ];
    const out = await ask(probe, parties);
    expect(out).toEqual([
      { party: parties[0], accountId: A2, oldestOverdueDueDate: null },
      { party: parties[1], accountId: A1, oldestOverdueDueDate: '2026-09-30' },
      // A party with no account yet (no posting, OQ-64) owes nothing.
      { party: parties[2], accountId: null, oldestOverdueDueDate: null },
    ]);
    // F9: no amount (and no days) leaves Receivables: Bookings uses none.
    expect(JSON.stringify(out, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(
      /Minor|daysOverdue/,
    );
  });

  it('BR-BKG-06 / ADR-0005 / F3: one read-only transaction and one read for the batch, scoped to the tenant and property, bounded by the statement timeout', async () => {
    const probe = newProbe();
    const parties: AccountParty[] = [
      { kind: 'unit', id: UNIT },
      { kind: 'member', id: MEMBER },
    ];
    await ask(probe, parties);
    expect(probe.snapshots).toEqual([{ tenantId: TENANT, propertyId: PROPERTY, userId: null }]);
    expect(probe.reads).toEqual([{ parties, today: '2026-12-03', timeoutMs: 1_800 }]);
  });

  it('ADR-0011 ruling 2: a paid invoice and one due today are not overdue, whatever a repository answers', async () => {
    const out = await ask(newProbe(), [{ kind: 'unit', id: A3_UNIT }]);
    expect(out).toEqual([{ party: { kind: 'unit', id: A3_UNIT }, accountId: A3, oldestOverdueDueDate: null }]);
  });

  it('NFR-08: a party the property does not hold owes nothing; an empty batch or malformed ids read nothing; a malformed today is refused', async () => {
    const probe = newProbe();
    const stranger: AccountParty = { kind: 'unit', id: '0195f3a0-0000-7000-8000-0000000007ff' };
    expect(await ask(probe, [stranger])).toEqual([{ party: stranger, accountId: null, oldestOverdueDueDate: null }]);
    expect(await ask(probe, [])).toEqual([]);
    const malformed: AccountParty = { kind: 'member', id: 'nope' };
    expect(await ask(probe, [malformed])).toEqual([{ party: malformed, accountId: null, oldestOverdueDueDate: null }]);
    expect(probe.reads.length).toBe(1);
    await expect(ask(probe, [{ kind: 'unit', id: UNIT }], { today: '2026-13-40' as LocalDate })).rejects.toThrow();
  });

  it.each([0, -5, 1.5, 600_001])(
    'F3 / OQ-219: a statement timeout of %s ms is refused before any read (the caller always bounds the read)',
    async (ms) => {
      const probe = newProbe();
      await expect(ask(probe, [{ kind: 'unit', id: UNIT }], { statementTimeoutMs: ms })).rejects.toThrow(
        /statementTimeoutMs/,
      );
      expect(probe.reads).toEqual([]);
    },
  );

  it('F9: forAccounts is no longer published (no caller)', () => {
    expect('forAccounts' in AccountStandingQuery.prototype).toBe(false);
  });
});
