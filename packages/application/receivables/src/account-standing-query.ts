import { accountStanding, type AccountStanding } from '@propsquare/domain-receivables';
import { isUuid, parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import type { AccountParty, ReceivablesDeps, StandingRow } from './ports';

/**
 * I6 slice 7 (BR-BKG-06, AMN-05, OQ-219): what another context may ask Receivables about the standing of accounts of one property
 * on the caller's property-local day `today`. Plain values; bigint paise.
 */
export interface AccountStandingRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  readonly accountIds: readonly string[];
  readonly today: LocalDate;
}

export interface PartyStandingRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  /** OQ-20: the booking's account by its party: the unit of a unit account, the member of a member account. */
  readonly parties: readonly AccountParty[];
  readonly today: LocalDate;
}

/** BR-BKG-06: the standing of a party's account; `accountId` null when the party has none yet (no posting, OQ-64). */
export interface PartyStanding extends Omit<AccountStanding, 'accountId'> {
  readonly party: AccountParty;
  readonly accountId: string | null;
}

export type { AccountStanding };

const keyOf = (p: AccountParty): string => `${p.kind}:${p.id}`;

/**
 * BR-BKG-06 / OQ-219: Receivables' published AccountStanding query (ADR-0005). Read-only and possibly stale (CLAUDE.md section 5):
 * per account the oldest overdue due date, the days since it and the overdue amount, from `isOverdue` exactly as I4 computes it
 * (ADR-0011 ruling 2, BR-BIL-06: posted or partially paid, from the day after the due date on the property's day). Batched: one
 * transaction and one statement for the whole request, never one per account; nothing is created or written. An account with
 * nothing overdue is a standing of zero; an id or party the property does not hold (another tenant's or property's, RLS and the
 * explicit tenant and property) is answered nothing, or for a party a standing of zero with no account.
 */
export class AccountStandingQuery {
  constructor(private readonly d: ReceivablesDeps) {}

  /** The standings of the named accounts that the property holds, in the order named (an unknown id is left out). */
  async forAccounts(input: AccountStandingRequest): Promise<AccountStanding[]> {
    const today = parseLocalDate(input.today);
    const ids = [...new Set(input.accountIds.filter(isUuid))];
    if (ids.length === 0) return [];
    const rows = await this.read(input.tenantId, input.propertyId, { accountIds: ids, parties: [] }, today);
    const byId = new Map(rows.map((r) => [r.accountId, r]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [accountStanding(row.accountId, row.invoices, today)] : [];
    });
  }

  /** One standing per party, in the order named; a party without an account (or a malformed id) owes nothing. */
  async forParties(input: PartyStandingRequest): Promise<PartyStanding[]> {
    const today = parseLocalDate(input.today);
    const wanted = new Map<string, AccountParty>();
    for (const p of input.parties) if (isUuid(p.id)) wanted.set(keyOf(p), { kind: p.kind, id: p.id });
    const rows =
      wanted.size === 0
        ? []
        : await this.read(input.tenantId, input.propertyId, { accountIds: [], parties: [...wanted.values()] }, today);
    const byParty = new Map<string, StandingRow>();
    for (const r of rows) {
      if (r.unitId) byParty.set(keyOf({ kind: 'unit', id: r.unitId }), r);
      if (r.memberId) byParty.set(keyOf({ kind: 'member', id: r.memberId }), r);
    }
    return input.parties.map((party) => {
      const row = wanted.has(keyOf(party)) ? byParty.get(keyOf(party)) : undefined;
      if (!row) return { party, accountId: null, oldestOverdueDueDate: null, daysOverdue: 0, overdueMinor: 0n };
      return { party, ...accountStanding(row.accountId, row.invoices, today) };
    });
  }

  private read(
    tenantId: string,
    propertyId: string,
    keys: { readonly accountIds: readonly string[]; readonly parties: readonly AccountParty[] },
    today: LocalDate,
  ): Promise<StandingRow[]> {
    return this.d.uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      if (!tx.accounts.standingOf) throw new Error('the account standing read is not bound');
      return tx.accounts.standingOf(keys, today);
    });
  }
}
