import { addDays, compareLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import { isOverdue, type InvoiceState } from './invoice-machine';

/**
 * I7 slice 7 (COM-04, OQ-327, BR-BIL-06): the defaulters audience of an announcement. An invoice is overdue from the day after its
 * due date (isOverdue), so on the property's day `today` it is `today - dueDate` days overdue. "At least N days overdue" is an
 * open invoice due on or before `today - N`; N is a whole number of days, at least 1 (1 is exactly isOverdue).
 */
export function defaulterDueDateCutoff(today: LocalDate, minDaysOverdue: number): LocalDate {
  if (!Number.isInteger(minDaysOverdue) || minDaysOverdue < 1)
    throw new RangeError('minDaysOverdue must be a whole number of days, at least 1');
  return addDays(today, -minDaysOverdue);
}

export function isOverdueByAtLeast(
  dueDate: LocalDate,
  today: LocalDate,
  state: InvoiceState,
  minDaysOverdue: number,
): boolean {
  return (
    isOverdue(dueDate, today, state) && compareLocalDate(dueDate, defaulterDueDateCutoff(today, minDaysOverdue)) <= 0
  );
}
