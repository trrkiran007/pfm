import { isLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import type { ReceivablesUnitOfWork } from './ports';

/**
 * I7 slice 6 (COM-03, BR-COM-03, OQ-337; I7.md "Contexts and published interfaces"): Receivables' published reads for the dues
 * reminders of Communications. Read-only and possibly stale (CLAUDE.md section 5): Communications re-checks each reminder at send
 * time through `forInvoices`. One transaction per call under the caller's tenant and property, batched, no row lock. Ids, dates
 * and paise only: never a name or a document number (ADR-0008).
 */
export interface OpenInvoiceForReminder {
  readonly invoiceId: string;
  /** The billable account. */
  readonly accountId: string;
  /** The bill-to member (the reminder's recipient); null for a vacant unit (nobody is reminded). */
  readonly billToMemberId: string | null;
  /** The account's unit (PRP-07 unit communication log); null for a member account. */
  readonly unitId: string | null;
  readonly dueDate: string;
  /** The balance now (total less paid), paise as a digit string. */
  readonly balanceMinor: string;
}

/** The settlement state of an invoice now (`posted`, `partially_paid`, `paid`, `cancelled`, or `draft`). */
export interface InvoiceReminderState {
  readonly invoiceId: string;
  readonly state: string;
}

export interface DuesReminderQueries {
  /** `DuesReminderQuery.openInvoicesDueOn`: the open invoices of the property due on any of the dates (de-duplicated). */
  openInvoicesDueOn(
    tenantId: string,
    propertyId: string,
    dueDates: readonly string[],
  ): Promise<OpenInvoiceForReminder[]>;
  /** `InvoiceReminderStatus.forInvoices` (BR-COM-03): the state of each invoice of the property; unknown ids are absent. */
  forInvoices(tenantId: string, propertyId: string, invoiceIds: readonly string[]): Promise<InvoiceReminderState[]>;
}

const OPEN: ReadonlySet<string> = new Set(['posted', 'partially_paid']);

export function createDuesReminderQueries(uow: ReceivablesUnitOfWork): DuesReminderQueries {
  return {
    async openInvoicesDueOn(tenantId, propertyId, dueDates) {
      const dates = [...new Set(dueDates)];
      for (const d of dates)
        if (!isLocalDate(d)) throw new TypeError('openInvoicesDueOn: each due date must be a date');
      if (dates.length === 0) return [];
      return uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
        if (!tx.invoices.openDueOn) throw new Error('openInvoicesDueOn: the invoice store has no openDueOn read');
        const rows = (await tx.invoices.openDueOn(dates as LocalDate[])).filter(
          (r) => r.propertyId === propertyId && OPEN.has(r.status) && dates.includes(r.dueDate),
        );
        const accounts = rows.length ? await tx.accounts.getMany([...new Set(rows.map((r) => r.accountId))]) : [];
        const unitOf = new Map(accounts.map((a) => [a.id, a.unitId ?? null] as const));
        return rows.map((r) => ({
          invoiceId: r.id,
          accountId: r.accountId,
          billToMemberId: r.billToMemberId,
          unitId: unitOf.get(r.accountId) ?? null,
          dueDate: r.dueDate,
          balanceMinor: (r.totalMinor - r.amountPaidMinor).toString(),
        }));
      });
    },
    async forInvoices(tenantId, propertyId, invoiceIds) {
      const unique = [...new Set(invoiceIds)];
      if (unique.length === 0) return [];
      return uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
        const byId = new Map((await tx.invoices.getMany(unique)).map((r) => [r.id, r] as const));
        return unique.flatMap((id) => {
          const r = byId.get(id);
          return r && r.propertyId === propertyId ? [{ invoiceId: r.id, state: r.status as string }] : [];
        });
      });
    },
  };
}
