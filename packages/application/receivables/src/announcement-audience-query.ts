import { defaulterDueDateCutoff } from '@propsquare/domain-receivables';
import { isLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import type { ReceivablesUnitOfWork } from './ports';

/**
 * I7 slice 7 (COM-04, OQ-327, BR-BIL-06; I7.md "Contexts and published interfaces"): Receivables' published read of the
 * defaulters audience of an announcement. A defaulter is the bill-to member of an open invoice (posted or partially paid) of the
 * property that is at least `minDaysOverdue` days overdue on the property's day `today` (`is_overdue`: from the day after the due
 * date), so its due date is on or before `today - minDaysOverdue`. Member ids only (never a name, an amount or a document number),
 * de-duplicated, ascending, keyset-paged by `after`. Read-only and possibly stale (CLAUDE.md section 5); one transaction per call
 * under the caller's tenant and property, no row lock.
 */
export interface DefaulterAudiencePage {
  readonly items: readonly string[];
  readonly next: string | null;
}

export interface DefaulterAudienceQuery {
  defaulterMemberIds(input: {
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
    async defaulterMemberIds(input) {
      if (!isLocalDate(input.today)) throw new TypeError('defaulterMemberIds: today must be a date');
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > DEFAULTER_AUDIENCE_MAX_PAGE)
        throw new RangeError(`defaulterMemberIds: limit must be 1..${DEFAULTER_AUDIENCE_MAX_PAGE}`);
      const cutoff = defaulterDueDateCutoff(input.today as LocalDate, input.minDaysOverdue);
      return uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
        if (typeof tx.invoices.overdueBillToMembers !== 'function')
          throw new Error('defaulterMemberIds: the invoice store has no overdueBillToMembers read');
        const rows = await tx.invoices.overdueBillToMembers(cutoff, input.after, input.limit + 1);
        const items = rows.slice(0, input.limit);
        return { items, next: rows.length > input.limit ? (items.at(-1) ?? null) : null };
      });
    },
  };
}
