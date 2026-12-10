import { accountStanding } from '@propsquare/domain-receivables';
import { isUuid, parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import type { AccountParty, ReceivablesDeps, StandingRow } from './ports';

/** Fix F3 (OQ-219): the longest statement timeout a caller may ask for (ten minutes; a booking asks for about two seconds). */
const MAX_STATEMENT_TIMEOUT_MS = 600_000;

/**
 * I6 slice 7 (BR-BKG-06, AMN-05, OQ-20, OQ-219): what another context may ask Receivables about the standing of the accounts of
 * one property, by party, on the caller's property-local day `today`. Plain values.
 */
export interface PartyStandingRequest {
  readonly tenantId: string;
  readonly propertyId: string;
  /** OQ-20: the booking's account by its party: the unit of a unit account, the member of a member account. */
  readonly parties: readonly AccountParty[];
  readonly today: LocalDate;
  /**
   * Fix F3 (OQ-219): the database cancels the read (statement and lock timeout) after this many milliseconds, whole and positive;
   * the caller sets it just under its own deadline so that a late read stops working instead of running on unseen.
   */
  readonly statementTimeoutMs: number;
}

/**
 * BR-BKG-06 / fix F9: the standing of a party's account, only what its caller (Bookings) uses: the account (null when the party
 * has none yet: no posting, OQ-64) and the due date of its oldest invoice `isOverdue` marks on `today` (null when nothing is
 * overdue). No amount and no days leave Receivables (Bookings counts the days in its domain; ADR-0008).
 */
export interface PartyStanding {
  readonly party: AccountParty;
  readonly accountId: string | null;
  readonly oldestOverdueDueDate: LocalDate | null;
}

const keyOf = (p: AccountParty): string => `${p.kind}:${p.id}`;

/**
 * BR-BKG-06 / OQ-219: Receivables' published AccountStanding query (ADR-0005). Read-only and possibly stale (CLAUDE.md section 5):
 * per party, its account and the oldest due date that `isOverdue` marks exactly as I4 computes it (ADR-0011 ruling 2, BR-BIL-06:
 * posted or partially paid, from the day after the due date on the property's day). Batched: one read-only transaction and one
 * statement for the whole request, never one per account; nothing is created or written; the database cancels the read after the
 * caller's statement timeout (fix F3). A party the property does not hold (another tenant's or property's, RLS and the explicit
 * tenant and property) owes nothing.
 */
export class AccountStandingQuery {
  constructor(private readonly d: ReceivablesDeps) {}

  /** One standing per party, in the order named; a party without an account (or a malformed id) owes nothing. */
  async forParties(input: PartyStandingRequest): Promise<PartyStanding[]> {
    const today = parseLocalDate(input.today);
    const timeoutMs = input.statementTimeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_STATEMENT_TIMEOUT_MS)
      throw new Error(
        `statementTimeoutMs must be a whole number of milliseconds from 1 to ${MAX_STATEMENT_TIMEOUT_MS}`,
      );
    const wanted = new Map<string, AccountParty>();
    for (const p of input.parties) if (isUuid(p.id)) wanted.set(keyOf(p), { kind: p.kind, id: p.id });
    const rows =
      wanted.size === 0
        ? []
        : await this.d.uow.snapshot({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, (tx) =>
            tx.accounts.standingOf([...wanted.values()], today, { timeoutMs }),
          );
    const byParty = new Map<string, StandingRow>();
    for (const r of rows) {
      if (r.unitId) byParty.set(keyOf({ kind: 'unit', id: r.unitId }), r);
      if (r.memberId) byParty.set(keyOf({ kind: 'member', id: r.memberId }), r);
    }
    return input.parties.map((party) => {
      const row = wanted.has(keyOf(party)) ? byParty.get(keyOf(party)) : undefined;
      if (!row) return { party, accountId: null, oldestOverdueDueDate: null };
      const standing = accountStanding(row.accountId, row.invoices, today);
      return { party, accountId: standing.accountId, oldestOverdueDueDate: standing.oldestOverdueDueDate };
    });
  }
}
