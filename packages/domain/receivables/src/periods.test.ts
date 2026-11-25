import { describe, expect, it } from 'vitest';
import { localDateInZone, parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import { billingPeriodContaining, type PeriodSettings } from './periods';
import { CYCLES, cycleMonths, type Cycle } from './billing-settings';

const d = (s: string) => parseLocalDate(s);
const settings = (over: Partial<PeriodSettings> = {}): PeriodSettings => ({
  cycle: 'monthly',
  financialYearStartMonth: 4,
  invoiceDay: 1,
  dueOffsetDays: 15,
  ...over,
});

describe('BIL-04 billing period boundaries per cycle and financial-year start (OQ-63)', () => {
  // [cycle, financial-year start month, date, period start, period end, financial year label]
  const table: [Cycle, number, string, string, string, string][] = [
    ['monthly', 4, '2027-05-15', '2027-05-01', '2027-05-31', '2027-28'],
    ['monthly', 4, '2027-04-01', '2027-04-01', '2027-04-30', '2027-28'],
    ['monthly', 4, '2027-03-31', '2027-03-01', '2027-03-31', '2026-27'],
    ['quarterly', 4, '2027-05-15', '2027-04-01', '2027-06-30', '2027-28'],
    ['quarterly', 4, '2027-02-10', '2027-01-01', '2027-03-31', '2026-27'],
    ['half_yearly', 4, '2027-05-15', '2027-04-01', '2027-09-30', '2027-28'],
    ['half_yearly', 4, '2027-10-01', '2027-10-01', '2028-03-31', '2027-28'],
    ['yearly', 4, '2027-05-15', '2027-04-01', '2028-03-31', '2027-28'],
    ['monthly', 1, '2027-01-01', '2027-01-01', '2027-01-31', '2027'],
    ['quarterly', 1, '2027-05-15', '2027-04-01', '2027-06-30', '2027'],
    ['half_yearly', 1, '2027-07-01', '2027-07-01', '2027-12-31', '2027'],
    ['yearly', 1, '2027-02-14', '2027-01-01', '2027-12-31', '2027'],
    ['monthly', 2, '2028-02-29', '2028-02-01', '2028-02-29', '2028-29'],
    ['yearly', 2, '2028-03-01', '2028-02-01', '2029-01-31', '2028-29'],
    ['yearly', 12, '2027-12-31', '2027-12-01', '2028-11-30', '2027-28'],
  ];
  it.each(table)(
    'BIL-04: %s cycle, financial year starting month %s, %s is in %s to %s (FY %s)',
    (cycle, startMonth, on, start, end, fy) => {
      const p = billingPeriodContaining(d(on), settings({ cycle, financialYearStartMonth: startMonth }));
      expect({ start: p.start, end: p.end, fy: p.financialYear }).toEqual({ start, end, fy });
    },
  );

  // About 35,000 period computations: a CI runner with coverage on exceeds the default 5 s, so the budget is explicit.
  it(
    'BIL-04: every cycle, every start month and every day of two years belong to one period of the cycle length',
    { timeout: 60_000 },
    () => {
      const days: LocalDate[] = [];
      for (let t = Date.UTC(2027, 0, 1); t <= Date.UTC(2028, 11, 31); t += 86_400_000)
        days.push(parseLocalDate(new Date(t).toISOString().slice(0, 10)));
      for (const cycle of CYCLES)
        for (let startMonth = 1; startMonth <= 12; startMonth++)
          for (const day of days) {
            const p = billingPeriodContaining(day, settings({ cycle, financialYearStartMonth: startMonth }));
            expect(p.start <= day && day <= p.end, `${cycle}/${startMonth}/${day}`).toBe(true);
            expect(p.start.slice(8), `${cycle}/${startMonth}/${day} starts on the 1st`).toBe('01');
            const months =
              (Number(p.end.slice(0, 4)) - Number(p.start.slice(0, 4))) * 12 +
              (Number(p.end.slice(5, 7)) - Number(p.start.slice(5, 7))) +
              1;
            expect(months, `${cycle}/${startMonth}/${day} length`).toBe(cycleMonths(cycle));
          }
    },
  );

  it('BR-MNY-06: the period is that of the property-local date, not of the UTC date of the same instant', () => {
    const instant = new Date('2027-03-31T20:00:00Z'); // 01:30 on 1 April in Asia/Kolkata
    const local = localDateInZone(instant, 'Asia/Kolkata');
    expect(local).toBe('2027-04-01');
    expect(billingPeriodContaining(local, settings()).start).toBe('2027-04-01');
    expect(billingPeriodContaining(localDateInZone(instant, 'UTC'), settings()).start).toBe('2027-03-01');
  });
});

describe('BIL-04 issue and due dates (billed in advance, invoice day 1 to 28, due offset 0 to 90, OQ-81)', () => {
  // [cycle, FY start, invoice day, due offset, date, issue date, due date]
  const table: [Cycle, number, number, number, string, string, string][] = [
    ['monthly', 4, 1, 15, '2027-05-15', '2027-05-01', '2027-05-16'],
    ['monthly', 4, 28, 0, '2027-05-15', '2027-05-28', '2027-05-28'],
    ['monthly', 4, 28, 90, '2027-05-15', '2027-05-28', '2027-08-26'],
    ['quarterly', 4, 28, 15, '2027-05-15', '2027-04-28', '2027-05-13'],
    ['monthly', 2, 28, 15, '2028-02-29', '2028-02-28', '2028-03-14'],
    ['monthly', 2, 28, 0, '2028-02-29', '2028-02-28', '2028-02-28'],
    ['yearly', 1, 28, 90, '2027-02-14', '2027-01-28', '2027-04-28'],
  ];
  it.each(table)(
    'BIL-04: %s, FY month %s, invoice day %s, due +%s: %s issues %s and falls due %s',
    (cycle, startMonth, invoiceDay, dueOffsetDays, on, issue, due) => {
      const p = billingPeriodContaining(
        d(on),
        settings({ cycle, financialYearStartMonth: startMonth, invoiceDay, dueOffsetDays }),
      );
      expect({ issue: p.issueDate, due: p.dueDate }).toEqual({ issue, due });
    },
  );

  it('OQ-81: an invoice day outside 1 to 28 and an offset outside 0 to 90 are refused', () => {
    expect(() => billingPeriodContaining(d('2027-05-15'), settings({ invoiceDay: 29 }))).toThrow(RangeError);
    expect(() => billingPeriodContaining(d('2027-05-15'), settings({ invoiceDay: 0 }))).toThrow(RangeError);
    expect(() => billingPeriodContaining(d('2027-05-15'), settings({ dueOffsetDays: 91 }))).toThrow(RangeError);
    expect(() => billingPeriodContaining(d('2027-05-15'), settings({ dueOffsetDays: -1 }))).toThrow(RangeError);
  });
});
