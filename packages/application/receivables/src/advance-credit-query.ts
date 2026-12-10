import { isUuid } from '@propsquare/shared-kernel';
import { canViewAccount, type ConsumerFacts } from './consumer-access';
import type { ConsumerFactsPort } from './consumer-documents';
import type { AccountParty, ReceivablesDeps } from './ports';

/**
 * I6 slice 2 (BKG-02, BR-BKG-03, OQ-213, BR-BIL-05): what another context may ask Receivables about the advance credit of
 * accounts, named by their party (the unit of a unit account, the member of a member account). Plain values; bigint paise.
 */
export interface UsableCreditRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  /**
   * I6 slice 2 fix F1 (architect M1, owner R11 and R12): the consumer asking. Receivables reads residency's facts for this
   * user (an active member, the units they occupy now; OQ-94) and decides which parties' credit they may see.
   */
  readonly userId: string;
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

/** F1: the account a party names, as canViewAccount reads it (a unit account names a unit, a member account a member). */
const visibleTo = (party: AccountParty, facts: ConsumerFacts): boolean =>
  canViewAccount(
    { id: '', unitId: party.kind === 'unit' ? party.id : null, memberId: party.kind === 'member' ? party.id : null },
    facts,
  );

/**
 * OQ-213: Receivables' published query of usable advance credit (ADR-0005). Read-only and possibly stale (CLAUDE.md
 * section 5): the payment from credit (slice 4) reserves it under the account lock in its own transaction. Batched: one
 * facts read, one transaction, one account read and one lot read for the whole request, nothing created. Reserved booking
 * lots (OQ-212) are not usable; reservations arrive with slice 4 and are subtracted there.
 *
 * F1 / R11 / R12: Receivables decides credit visibility. A party is answered only when canViewAccount lets the consumer see
 * its account now (any active occupant of a unit, R11; their own member account; never a suspended or invited member,
 * OQ-94) and the billing module is enabled; any other party is answered null and never read.
 */
export class AdvanceCreditQuery {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly facts: ConsumerFactsPort,
  ) {}

  async usable(input: UsableCreditRequest): Promise<(UsableCredit | null)[]> {
    if (input.parties.length === 0) return [];
    // R12: with billing disabled no financial fact is shown; nothing is read.
    if (!(await this.d.modules.isEnabled(input.tenantId, input.propertyId, 'billing')))
      return input.parties.map(() => null);
    const facts = await this.facts.consumerFacts({
      tenantId: input.tenantId,
      propertyId: input.propertyId,
      userId: input.userId,
      asOf: this.d.clock.now(),
    });
    const wanted = new Map<string, AccountParty>();
    for (const p of input.parties)
      if (isUuid(p.id) && visibleTo(p, facts)) wanted.set(keyOf(p), { kind: p.kind, id: p.id });
    const found = new Map<string, { accountId: string; usableMinor: bigint }>();
    if (wanted.size > 0) {
      await this.d.uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
        const accounts = await tx.accounts.peekParties([...wanted.values()]);
        const lots = await tx.credit.lotsOfMany(accounts.map((a) => a.id));
        for (const a of accounts) {
          if (!canViewAccount(a, facts)) continue;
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
      if (!wanted.has(keyOf(party))) return null;
      const hit = found.get(keyOf(party));
      return { party, accountId: hit?.accountId ?? null, usableMinor: hit?.usableMinor ?? 0n };
    });
  }
}
