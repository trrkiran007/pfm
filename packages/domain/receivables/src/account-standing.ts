import { daysBetween, type LocalDate } from '@propsquare/shared-kernel';
import { isOverdue, type InvoiceState } from './invoice-machine';

/** I6 slice 7 (BR-BKG-06): what the standing reads of one invoice (integer paise, BR-MNY-01). */
export interface StandingInvoice {
  readonly dueDate: LocalDate;
  readonly status: InvoiceState;
  readonly totalMinor: bigint;
  readonly amountPaidMinor: bigint;
}

/**
 * I6 slice 7 (BR-BKG-06, AMN-05, OQ-219): the standing of one billable account on the property's day `today`. Only invoices that
 * `isOverdue` marks count (ADR-0011 ruling 2, BR-BIL-06: posted or partially paid, from the day after the due date), so a partially
 * paid past-due invoice counts with its open amount and a paid, cancelled or draft one never does. `daysOverdue` is the whole days
 * from the oldest overdue due date to today (0 when nothing is overdue).
 */
export interface AccountStanding {
  readonly accountId: string;
  readonly oldestOverdueDueDate: LocalDate | null;
  readonly daysOverdue: number;
  readonly overdueMinor: bigint;
}

export function accountStanding(
  accountId: string,
  invoices: readonly StandingInvoice[],
  today: LocalDate,
): AccountStanding {
  let oldest: LocalDate | null = null;
  let overdueMinor = 0n;
  for (const i of invoices) {
    if (!isOverdue(i.dueDate, today, i.status)) continue;
    overdueMinor += i.totalMinor - i.amountPaidMinor;
    if (oldest === null || i.dueDate < oldest) oldest = i.dueDate;
  }
  return {
    accountId,
    oldestOverdueDueDate: oldest,
    daysOverdue: oldest === null ? 0 : daysBetween(oldest, today),
    overdueMinor,
  };
}
