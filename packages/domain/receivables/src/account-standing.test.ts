import { parseLocalDate, type LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { accountStanding, type StandingInvoice } from './index';

/**
 * I6 slice 7 (BR-BKG-06, AMN-05, OQ-219, ADR-0011 ruling 2, BR-BIL-06): the standing of one billable account on the property's
 * day `today`, from its invoices exactly as `isOverdue` decides them: an invoice is overdue from the day after its due date while
 * it is posted or partially paid. The standing names the oldest overdue due date, the whole days since it and the open amount of
 * every overdue invoice (integer paise). Nothing overdue is a standing of zero. Pure; synthetic values.
 */
const ACCOUNT = '0195f3a0-0000-7000-8000-0000000007a1';
const d = (s: string): LocalDate => parseLocalDate(s);
const inv = (dueDate: string, status: StandingInvoice['status'], total = 118_000n, paid = 0n): StandingInvoice => ({
  dueDate: d(dueDate),
  status,
  totalMinor: total,
  amountPaidMinor: paid,
});

describe('BR-BKG-06 / ADR-0011 ruling 2 the account standing from is_overdue', () => {
  it('BR-BKG-06: an account with nothing overdue has a standing of zero (no due date, 0 days, 0 paise)', () => {
    expect(accountStanding(ACCOUNT, [], d('2026-12-03'))).toEqual({
      accountId: ACCOUNT,
      oldestOverdueDueDate: null,
      daysOverdue: 0,
      overdueMinor: 0n,
    });
  });

  it('BR-BIL-06: an invoice due today is not overdue; the day after its due date it is, by 1 day', () => {
    expect(accountStanding(ACCOUNT, [inv('2026-12-03', 'posted')], d('2026-12-03')).daysOverdue).toBe(0);
    expect(accountStanding(ACCOUNT, [inv('2026-12-03', 'posted')], d('2026-12-04'))).toEqual({
      accountId: ACCOUNT,
      oldestOverdueDueDate: '2026-12-03',
      daysOverdue: 1,
      overdueMinor: 118_000n,
    });
  });

  it('BR-BKG-06 / ADR-0011: a partially paid past-due invoice counts, with its open amount only', () => {
    const s = accountStanding(ACCOUNT, [inv('2026-10-15', 'partially_paid', 118_000n, 50_000n)], d('2026-12-03'));
    expect(s).toMatchObject({ oldestOverdueDueDate: '2026-10-15', daysOverdue: 49, overdueMinor: 68_000n });
  });

  it('BR-BKG-06: a paid, a cancelled and a draft invoice past their due dates do not count', () => {
    const s = accountStanding(
      ACCOUNT,
      [inv('2026-09-01', 'paid', 118_000n, 118_000n), inv('2026-09-02', 'cancelled'), inv('2026-09-03', 'draft')],
      d('2026-12-03'),
    );
    expect(s).toEqual({ accountId: ACCOUNT, oldestOverdueDueDate: null, daysOverdue: 0, overdueMinor: 0n });
  });

  it('BR-BKG-06: the oldest overdue due date decides the days; the amount sums every overdue invoice, never one not yet due', () => {
    const s = accountStanding(
      ACCOUNT,
      [inv('2026-11-15', 'posted'), inv('2026-08-31', 'partially_paid', 100_000n, 1n), inv('2026-12-20', 'posted')],
      d('2026-12-03'),
    );
    expect(s).toEqual({
      accountId: ACCOUNT,
      oldestOverdueDueDate: '2026-08-31',
      daysOverdue: 94,
      overdueMinor: 118_000n + 99_999n,
    });
  });

  it('BR-BKG-06: the days cross month and year ends on calendar dates (31 Dec to 1 Mar is 60 days)', () => {
    expect(accountStanding(ACCOUNT, [inv('2026-12-31', 'posted')], d('2027-03-01')).daysOverdue).toBe(60);
    expect(accountStanding(ACCOUNT, [inv('2027-01-31', 'posted')], d('2027-03-01')).daysOverdue).toBe(29);
  });
});
