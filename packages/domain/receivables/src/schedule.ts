import type { LocalDate } from '@propsquare/shared-kernel';
import { billingPeriodContaining, type BillingPeriod, type PeriodSettings } from './periods';

/**
 * BIL-06 (pure, deterministic): the recurring period whose invoice day is `today`, or null. `today` is the property-local
 * date (BR-MNY-06): the caller converts the scheduler's instant with the property timezone first, so a run fires on the
 * invoice day of each property's own zone, never on the UTC day. A period of a cycle longer than a month is due only on
 * the invoice day of its first month (OQ-63).
 */
export function scheduledRecurringPeriod(today: LocalDate, s: PeriodSettings): BillingPeriod | null {
  const period = billingPeriodContaining(today, s);
  return period.issueDate === today ? period : null;
}
