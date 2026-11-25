import { describe, expect, it } from 'vitest';
import { parseLocalDate } from '@propsquare/shared-kernel';
import { scheduledRecurringPeriod } from './schedule';
import type { PeriodSettings } from './periods';

const d = (s: string) => parseLocalDate(s);
const settings = (over: Partial<PeriodSettings> = {}): PeriodSettings => ({
  cycle: 'monthly',
  financialYearStartMonth: 4,
  invoiceDay: 1,
  dueOffsetDays: 15,
  ...over,
});

describe('BIL-06 the scheduler fires a recurring run only on the invoice day of its period (OQ-63, OQ-81)', () => {
  it('BIL-06: Given invoice day 1 monthly, When today is the first of a month, Then that month is the scheduled period', () => {
    const p = scheduledRecurringPeriod(d('2026-12-01'), settings());
    expect(p).not.toBeNull();
    expect(p?.start).toBe('2026-12-01');
    expect(p?.end).toBe('2026-12-31');
    expect(p?.issueDate).toBe('2026-12-01');
    expect(p?.financialYear).toBe('2026-27');
  });

  it('BIL-06: Given invoice day 1 monthly, When today is not the invoice day, Then nothing is scheduled', () => {
    expect(scheduledRecurringPeriod(d('2026-12-02'), settings())).toBeNull();
    expect(scheduledRecurringPeriod(d('2026-11-30'), settings())).toBeNull();
  });

  it('BIL-06: Given invoice day 28, When today is 28 February in a leap year, Then that February is scheduled', () => {
    const p = scheduledRecurringPeriod(d('2028-02-28'), settings({ invoiceDay: 28 }));
    expect(p?.start).toBe('2028-02-01');
    expect(p?.end).toBe('2028-02-29');
    expect(scheduledRecurringPeriod(d('2028-02-29'), settings({ invoiceDay: 28 }))).toBeNull();
  });

  it('BIL-06: Given invoice day 28, When today is 28 February in a common year, Then that February is scheduled and 1 March is not', () => {
    expect(scheduledRecurringPeriod(d('2027-02-28'), settings({ invoiceDay: 28 }))?.end).toBe('2027-02-28');
    expect(scheduledRecurringPeriod(d('2027-03-01'), settings({ invoiceDay: 28 }))).toBeNull();
  });

  it('BIL-06: Given the financial year starts in April, When today is 1 April, Then the new year series period is scheduled with the new financial year', () => {
    const p = scheduledRecurringPeriod(d('2027-04-01'), settings());
    expect(p?.financialYear).toBe('2027-28');
    expect(scheduledRecurringPeriod(d('2027-03-01'), settings())?.financialYear).toBe('2026-27');
  });

  it('BIL-06: Given a quarterly cycle, When today is the invoice day of a later month of the quarter, Then nothing is scheduled', () => {
    expect(scheduledRecurringPeriod(d('2027-04-01'), settings({ cycle: 'quarterly' }))?.end).toBe('2027-06-30');
    expect(scheduledRecurringPeriod(d('2027-05-01'), settings({ cycle: 'quarterly' }))).toBeNull();
    expect(scheduledRecurringPeriod(d('2027-07-01'), settings({ cycle: 'quarterly' }))?.start).toBe('2027-07-01');
  });

  it('BIL-06: Given a yearly cycle, When today is the invoice day of the financial year, Then the whole year is scheduled once', () => {
    const p = scheduledRecurringPeriod(d('2027-04-01'), settings({ cycle: 'yearly' }));
    expect(p?.start).toBe('2027-04-01');
    expect(p?.end).toBe('2028-03-31');
    expect(scheduledRecurringPeriod(d('2027-05-01'), settings({ cycle: 'yearly' }))).toBeNull();
  });

  it('BIL-06: Given a setting outside its range, When it is scheduled, Then the period refuses it (OQ-81)', () => {
    expect(() => scheduledRecurringPeriod(d('2027-04-01'), settings({ invoiceDay: 29 }))).toThrow(RangeError);
  });
});
