import { isUuid } from '@propsquare/shared-kernel';
import type { AccountParty, ReceivablesDeps } from './ports';

/**
 * I6 slice 2 (BKG-02, BR-BKG-03, OQ-213, BR-BIL-05): what another context may ask Receivables about the advance credit of
 * accounts, named by their party (the unit of a unit account, the member of a member account). Plain values; bigint paise.
 */
export interface UsableCreditRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly parties: readonly AccountParty[];
}

export interface UsableCredit {
  readonly party: AccountParty;
  /** The party's account; null when the party has none yet (an account is created at its first posting, OQ-64). */
  readonly accountId: string | null;
  /** BR-BIL-05: what a posting would apply now (the remainders of the account's live lots); 0 without an account. */
  readonly usableMinor: bigint;
}

const keyOf = (p: AccountParty): string => `${p.kind}:${p.id}`;

/**
 * OQ-213: Receivables' published query of usable advance credit (ADR-0005). Read-only and possibly stale (CLAUDE.md
 * section 5): the payment from credit (slice 4) reserves it under the account lock in its own transaction. Batched: one
 * transaction, one account read and one lot read for the whole request, nothing created. Reserved booking lots (OQ-212)
 * are not usable; reservations arrive with slice 4 and are subtracted there.
 */
export class AdvanceCreditQuery {
  constructor(private readonly d: ReceivablesDeps) {}

  async usable(input: UsableCreditRequest): Promise<UsableCredit[]> {
    if (input.parties.length === 0) return [];
    const wanted = new Map<string, AccountParty>();
    for (const p of input.parties) if (isUuid(p.id)) wanted.set(keyOf(p), { kind: p.kind, id: p.id });
    const found = new Map<string, { accountId: string; usableMinor: bigint }>();
    if (wanted.size > 0) {
      await this.d.uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
        const accounts = await tx.accounts.peekParties([...wanted.values()]);
        const lots = await tx.credit.lotsOfMany(accounts.map((a) => a.id));
        for (const a of accounts) {
          const party: AccountParty = a.unitId
            ? { kind: 'unit', id: a.unitId }
            : { kind: 'member', id: a.memberId ?? '' };
          if (!wanted.has(keyOf(party))) continue;
          const usableMinor = (lots.get(a.id) ?? [])
            .filter((l) => l.accountId === a.id && l.remainingMinor > 0n)
            .reduce((sum, l) => sum + l.remainingMinor, 0n);
          found.set(keyOf(party), { accountId: a.id, usableMinor });
        }
      });
    }
    return input.parties.map((party) => {
      const hit = found.get(keyOf(party));
      return { party, accountId: hit?.accountId ?? null, usableMinor: hit?.usableMinor ?? 0n };
    });
  }
}
