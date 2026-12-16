import { defaulterDueDateCutoff } from '@propsquare/domain-receivables';
import { isLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import type { ReceivablesUnitOfWork } from './ports';

/**
 * I7 slice 7 (COM-04, OQ-327, BR-BIL-06; I7.md "Contexts and published interfaces") and its fix pass (owner ruling R48):
 * Receivables' published read of the defaulters audience of an announcement. A defaulter is a billable account of the property
 * with an open, numbered invoice (posted or partially paid) at least `minDaysOverdue` days overdue on the property's day `today`
 * (`is_overdue`: from the day after the due date), so due on or before `today - minDaysOverdue`. Each account comes with its party
 * (its unit, or its member); Communications resolves the bill-to member of a unit account through Residency (OQ-145). Ids only
 * (never a name, an amount or a document number), ascending by account, keyset-paged by `after`. Read-only and possibly stale
 * (CLAUDE.md section 5); one transaction per call under the caller's tenant and property, no row lock.
 */
export interface DefaulterAccountRef {
  readonly accountId: string;
  readonly unitId: string | null;
  readonly memberId: string | null;
}

export interface DefaulterAudiencePage {
  readonly items: readonly DefaulterAccountRef[];
  readonly next: string | null;
}

export interface DefaulterAudienceQuery {
  defaulterAccounts(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    /** The property-local day (YYYY-MM-DD) the caller computed in the property timezone (BR-MNY-06). */
    readonly today: string;
    readonly minDaysOverdue: number;
    readonly after: string | null;
    readonly limit: number;
  }): Promise<DefaulterAudiencePage>;
}

/** The largest page one call answers. */
export const DEFAULTER_AUDIENCE_MAX_PAGE = 5000;

export function createAnnouncementAudienceQueries(uow: ReceivablesUnitOfWork): DefaulterAudienceQuery {
  return {
    async defaulterAccounts(input) {
      if (!isLocalDate(input.today)) throw new TypeError('defaulterAccounts: today must be a date');
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > DEFAULTER_AUDIENCE_MAX_PAGE)
        throw new RangeError(`defaulterAccounts: limit must be 1..${DEFAULTER_AUDIENCE_MAX_PAGE}`);
      const cutoff = defaulterDueDateCutoff(input.today as LocalDate, input.minDaysOverdue);
      return uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
        if (typeof tx.invoices.overdueAccounts !== 'function')
          throw new Error('defaulterAccounts: the invoice store has no overdueAccounts read');
        const rows = await tx.invoices.overdueAccounts(cutoff, input.after, input.limit + 1);
        const items = rows
          .slice(0, input.limit)
          .map((r) => ({ accountId: r.accountId, unitId: r.unitId, memberId: r.memberId }));
        return { items, next: rows.length > input.limit ? (items.at(-1)?.accountId ?? null) : null };
      });
    },
  };
}
