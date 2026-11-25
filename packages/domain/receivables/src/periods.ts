import { financialYearOf, type LocalDate } from '@propsquare/shared-kernel';
import { cycleMonths, type Cycle } from './billing-settings';
import { dueDateFor } from './invoice-amounts';

/**
 * BIL-04 / OQ-63 billing periods (pure). Periods are anchored on the financial-year start month and billed in advance:
 * a period of the cycle's length starts on the first day of a month of the financial year, and its invoice is issued on
 * the configured invoice day of that first month (OQ-81: 1 to 28). Dates are local dates of the property (BR-MNY-06): the
 * caller converts the instant with the property timezone first.
 */
export interface PeriodSettings {
  readonly cycle: Cycle;
  readonly financialYearStartMonth: number;
  readonly invoiceDay: number;
  readonly dueOffsetDays: number;
}

export interface BillingPeriod {
  /** First day of the period. */
  readonly start: LocalDate;
  /** Last day of the period (inclusive). */
  readonly end: LocalDate;
  /** The financial year of the period's first month (label as financialYearOf gives it). */
  readonly financialYear: string;
  readonly issueDate: LocalDate;
  readonly dueDate: LocalDate;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The period that contains `date`. Throws RangeError for a setting outside its allowed range (OQ-81). */
export function billingPeriodContaining(date: LocalDate, s: PeriodSettings): BillingPeriod {
  if (!Number.isInteger(s.invoiceDay) || s.invoiceDay < 1 || s.invoiceDay > 28)
    throw new RangeError('the invoice day is a whole number from 1 to 28 (OQ-81)');
  const fy = financialYearOf(date, s.financialYearStartMonth);
  const fyStartYear = Number(fy.start.slice(0, 4));
  const fyStartMonth = Number(fy.start.slice(5, 7));
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const monthInYear = (y - fyStartYear) * 12 + (m - fyStartMonth); // 0 to 11
  const block = cycleMonths(s.cycle);
  const first = fyStartYear * 12 + (fyStartMonth - 1) + Math.floor(monthInYear / block) * block; // absolute month
  const last = first + block - 1;
  const startY = Math.floor(first / 12);
  const startM = (first % 12) + 1;
  const endY = Math.floor(last / 12);
  const endM = (last % 12) + 1;
  const lastDay = new Date(Date.UTC(endY, endM, 0)).getUTCDate();
  const start = `${startY}-${pad(startM)}-01` as LocalDate;
  const end = `${endY}-${pad(endM)}-${pad(lastDay)}` as LocalDate;
  const issueDate = `${startY}-${pad(startM)}-${pad(s.invoiceDay)}` as LocalDate;
  return { start, end, financialYear: fy.label, issueDate, dueDate: dueDateFor(issueDate, s.dueOffsetDays) };
}
