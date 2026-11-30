import type { LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { AdvanceCreditQuery, type UsableCreditRequest } from './public';
import type { AccountRow, CreditLotRow, ReceivablesDeps, ReceivablesScope, ReceivablesTx } from './ports';

/**
 * I6 slice 2 application (BKG-02, BR-BKG-03, OQ-213, BR-BIL-05, ADR-0005): Receivables' published, read-only and batched
 * query of the usable advance credit of accounts named by their party (a unit or a member). Usable credit is what a posting
 * would apply under BR-BIL-05: the remainders of the account's live lots (reversed lots are not lots). Reservations of
 * booking payments (OQ-212) arrive with slice 4 and will be subtracted then. One transaction, one account read and one lot
 * read for the whole batch; nothing is created or written; a party without an account has no credit.
 */
const TENANT = '0195f3a0-0000-7000-8000-000000000001';
const PROPERTY = '0195f3a0-0000-7000-8000-000000000002';
const UNIT = '0195f3a0-0000-7000-8000-0000000000d1';
const OTHER_UNIT = '0195f3a0-0000-7000-8000-0000000000d2';
const MEMBER = '0195f3a0-0000-7000-8000-0000000000b1';
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000000a1';
const MEMBER_ACCOUNT = '0195f3a0-0000-7000-8000-0000000000a2';

const account = (id: string, party: { unitId?: string; memberId?: string }): AccountRow =>
  ({
    id,
    tenantId: TENANT,
    propertyId: PROPERTY,
    unitId: party.unitId ?? null,
    memberId: party.memberId ?? null,
    balanceMinor: 0n,
    advanceBalanceMinor: 0n,
    ledgerSeq: 0,
    version: 1,
  }) as AccountRow;

const lot = (accountId: string, id: string, remainingMinor: bigint): CreditLotRow => ({
  id,
  accountId,
  creditOn: '2026-11-01' as LocalDate,
  originalMinor: remainingMinor > 0n ? remainingMinor : 1n,
  remainingMinor,
  origin: 'payment_overpayment',
});

interface Probe {
  runs: ReceivablesScope[];
  peeks: unknown[][];
  lotReads: string[][];
  open: boolean;
}

function deps(probe: Probe, accounts: AccountRow[], lots: CreditLotRow[]): ReceivablesDeps {
  const tx = {
    accounts: {
      peekParties: async (parties: readonly { kind: string; id: string }[]) => {
        probe.peeks.push([...parties]);
        return accounts.filter((a) =>
          parties.some((p) => (p.kind === 'unit' ? a.unitId === p.id : a.memberId === p.id)),
        );
      },
    },
    credit: {
      lotsOfMany: async (ids: readonly string[]) => {
        probe.lotReads.push([...ids]);
        const out = new Map<string, CreditLotRow[]>();
        for (const l of lots.filter((x) => ids.includes(x.accountId)))
          out.set(l.accountId, [...(out.get(l.accountId) ?? []), l]);
        return out;
      },
    },
  };
  // Read-only: any other repository (or a write method) reached from the query fails the test.
  const guarded = new Proxy(tx, {
    get(target, key: string) {
      if (key in target) return target[key as keyof typeof target];
      throw new Error(`the credit query reached tx.${key}`);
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
  } as unknown as ReceivablesDeps;
}

const newProbe = (): Probe => ({ runs: [], peeks: [], lotReads: [], open: false });
const req = (parties: UsableCreditRequest['parties']): UsableCreditRequest => ({
  tenantId: TENANT,
  propertyId: PROPERTY,
  parties,
});

describe('OQ-213 / BKG-02 AdvanceCreditQuery.usable: the usable advance credit of accounts by party', () => {
  it('OQ-213: the usable credit of an account is the sum of its lots’ remainders; a party without an account has none', async () => {
    const probe = newProbe();
    const q = new AdvanceCreditQuery(
      deps(
        probe,
        [account(ACCOUNT, { unitId: UNIT })],
        [lot(ACCOUNT, 'l1', 50_000n), lot(ACCOUNT, 'l2', 30_000n), lot(ACCOUNT, 'l3', 0n)],
      ),
    );
    const out = await q.usable(
      req([
        { kind: 'unit', id: UNIT },
        { kind: 'member', id: MEMBER },
      ]),
    );
    expect(out).toEqual([
      { party: { kind: 'unit', id: UNIT }, accountId: ACCOUNT, usableMinor: 80_000n },
      { party: { kind: 'member', id: MEMBER }, accountId: null, usableMinor: 0n },
    ]);
  });

  it('ADR-0005 / M1: one transaction in the tenant and property, one account read and one lot read for the batch', async () => {
    const probe = newProbe();
    const q = new AdvanceCreditQuery(
      deps(
        probe,
        [account(ACCOUNT, { unitId: UNIT }), account(MEMBER_ACCOUNT, { memberId: MEMBER })],
        [lot(MEMBER_ACCOUNT, 'm1', 7n)],
      ),
    );
    const out = await q.usable(
      req([
        { kind: 'unit', id: UNIT },
        { kind: 'unit', id: OTHER_UNIT },
        { kind: 'member', id: MEMBER },
      ]),
    );
    expect(probe.runs).toEqual([{ tenantId: TENANT, propertyId: PROPERTY, userId: null }]);
    expect(probe.peeks).toHaveLength(1);
    expect(probe.lotReads).toEqual([[ACCOUNT, MEMBER_ACCOUNT]]);
    expect(out.map((c) => [c.accountId, c.usableMinor])).toEqual([
      [ACCOUNT, 0n],
      [null, 0n],
      [MEMBER_ACCOUNT, 7n],
    ]);
  });

  it('OQ-213: answers follow the order of the request, a repeated party answered each time and read once', async () => {
    const probe = newProbe();
    const q = new AdvanceCreditQuery(deps(probe, [account(ACCOUNT, { unitId: UNIT })], [lot(ACCOUNT, 'l1', 12n)]));
    const out = await q.usable(
      req([
        { kind: 'unit', id: UNIT },
        { kind: 'unit', id: UNIT },
      ]),
    );
    expect(out.map((c) => c.usableMinor)).toEqual([12n, 12n]);
    expect(probe.peeks).toEqual([[{ kind: 'unit', id: UNIT }]]);
  });

  it('OQ-213: an empty request reads nothing and opens no transaction', async () => {
    const probe = newProbe();
    const q = new AdvanceCreditQuery(deps(probe, [], []));
    expect(await q.usable(req([]))).toEqual([]);
    expect(probe.runs).toHaveLength(0);
  });

  it('F10 pattern: a malformed party id is never sent to the database and has no credit', async () => {
    const probe = newProbe();
    const q = new AdvanceCreditQuery(deps(probe, [account(ACCOUNT, { unitId: UNIT })], [lot(ACCOUNT, 'l1', 5n)]));
    const out = await q.usable(
      req([
        { kind: 'unit', id: 'unit-1' },
        { kind: 'unit', id: UNIT },
      ]),
    );
    expect(out).toEqual([
      { party: { kind: 'unit', id: 'unit-1' }, accountId: null, usableMinor: 0n },
      { party: { kind: 'unit', id: UNIT }, accountId: ACCOUNT, usableMinor: 5n },
    ]);
    expect(probe.peeks).toEqual([[{ kind: 'unit', id: UNIT }]]);
  });

  it('OQ-213: an account with no lots reads no lots row of another account and has no credit', async () => {
    const probe = newProbe();
    const q = new AdvanceCreditQuery(
      deps(probe, [account(ACCOUNT, { unitId: UNIT })], [lot('0195f3a0-0000-7000-8000-0000000000ff', 'x', 99n)]),
    );
    const out = await q.usable(req([{ kind: 'unit', id: UNIT }]));
    expect(out[0]).toMatchObject({ accountId: ACCOUNT, usableMinor: 0n });
  });
});
