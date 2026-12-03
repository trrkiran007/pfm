import type { LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  BOOKING_OFFLINE_MODES,
  nextRecurringDueDate,
  planBookingOfflinePayment,
  type BookingOfflinePaymentInput,
  type PeriodSettings,
} from './index';

/**
 * I6 slice 6 domain (BKG-06, OQ-214, OQ-215, OQ-81, BR-PAY-06, BR-PAY-07, OQ-105). Pure tables:
 *
 * - The offline payment of a staff booking: cash, bank transfer, UPI or demand draft; a cheque is refused (it is subject to
 *   realisation and has no booking compensation, OQ-214); front desk records cash only (OQ-105); a payment the I5 rules would
 *   send for approval (front-desk cash above the property limit, a date back beyond the configured days, or both) is refused with
 *   422 BOOKING_PAYMENT_NEEDS_APPROVAL naming the approvals (staff use add to invoice instead); a future date is 400.
 * - The due date of an add-to-invoice booking invoice (OQ-215): the property's next recurring due date, the issue day of the next
 *   billing period whose invoice day is after the posting day, plus the due offset (OQ-81), on property-local dates. A booking
 *   posted on the invoice day itself goes with the following period (that day's run may already be posted).
 */
const TODAY = '2026-12-10' as LocalDate;
const plan = (over: Partial<BookingOfflinePaymentInput> = {}) =>
  planBookingOfflinePayment({
    mode: 'cash',
    recorderRole: 'PROPERTY_MANAGER',
    amountMinor: 677_000n,
    paymentDate: TODAY,
    today: TODAY,
    frontDeskCashLimitMinor: 1_000_000n,
    backdateLimitDays: 30,
    ...over,
  });

describe('BKG-06 / OQ-214 offline modes and the approval refusal table', () => {
  it('OQ-214: the booking offline modes are cash, bank transfer, UPI and demand draft (no cheque)', () => {
    expect([...BOOKING_OFFLINE_MODES]).toEqual(['cash', 'bank_transfer', 'upi', 'demand_draft']);
  });

  it.each(BOOKING_OFFLINE_MODES)('BKG-06: %s recorded by a property manager today posts at once (success)', (mode) => {
    expect(plan({ mode })).toEqual({ ok: true, value: { initialState: 'success' } });
  });

  it('OQ-214: a cheque is refused (400 on mode); so is a mode that is not an offline mode', () => {
    for (const mode of ['cheque', 'online', 'card'] as const) {
      const r = plan({ mode: mode as never });
      expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'mode' }] });
    }
  });

  it('OQ-105: front desk records cash only (403 FORBIDDEN for any other mode)', () => {
    expect(plan({ recorderRole: 'FRONT_DESK', mode: 'cash' }).ok).toBe(true);
    for (const mode of ['bank_transfer', 'upi', 'demand_draft'] as const) {
      const r = plan({ recorderRole: 'FRONT_DESK', mode });
      expect(!r.ok && r.error.code).toBe('FORBIDDEN');
    }
  });

  it.each([
    [
      'front-desk cash one paisa above the limit',
      { recorderRole: 'FRONT_DESK', amountMinor: 1_000_001n },
      ['cash_limit'],
    ],
    ['a date 31 days back', { paymentDate: '2026-11-09' }, ['backdate']],
    [
      'front-desk cash above the limit and 31 days back',
      { recorderRole: 'FRONT_DESK', amountMinor: 1_000_001n, paymentDate: '2026-11-09' },
      ['cash_limit', 'backdate'],
    ],
  ] as const)(
    'BR-PAY-06 / BR-PAY-07: %s needs approval: 422 BOOKING_PAYMENT_NEEDS_APPROVAL',
    (_label, over, approvals) => {
      const r = plan(over as Partial<BookingOfflinePaymentInput>);
      expect(!r.ok && r.error).toMatchObject({
        code: 'BOOKING_PAYMENT_NEEDS_APPROVAL',
        details: [{ approvals: [...approvals] }],
      });
    },
  );

  it('BR-PAY-07: front-desk cash exactly at the limit, and a manager’s cash above it, need no approval', () => {
    expect(plan({ recorderRole: 'FRONT_DESK', amountMinor: 1_000_000n }).ok).toBe(true);
    expect(plan({ recorderRole: 'PROPERTY_MANAGER', amountMinor: 50_000_000n }).ok).toBe(true);
    expect(plan({ recorderRole: 'TENANT_ADMIN', amountMinor: 50_000_000n }).ok).toBe(true);
  });

  it('BR-PAY-06: a date exactly the configured days back needs no approval; a future date is 400', () => {
    expect(plan({ paymentDate: '2026-11-10' as LocalDate }).ok).toBe(true);
    const future = plan({ paymentDate: '2026-12-11' as LocalDate });
    expect(!future.ok && future.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [{ field: 'paymentDate' }],
    });
  });
});

const MONTHLY: PeriodSettings = { cycle: 'monthly', financialYearStartMonth: 4, invoiceDay: 1, dueOffsetDays: 15 };
// I6 slice 6 fix F2 (R26, OQ-281): the reference day is the confirmation or approval day; on the invoice day itself the answer
// depends on whether that period's recurring run has started. The slice 6 tables below are read as "the run has started".
const due = (today: string, over: Partial<PeriodSettings> = {}, runStarted = true) =>
  nextRecurringDueDate(today as LocalDate, { ...MONTHLY, ...over }, runStarted);

describe('OQ-215 / OQ-81 the add-to-invoice due date (the next recurring due date)', () => {
  it.each([
    ['before the invoice day', '2026-12-04', { invoiceDay: 5 }, '2026-12-20'],
    ['on the invoice day (goes with the next period)', '2026-12-05', { invoiceDay: 5 }, '2027-01-20'],
    ['after the invoice day', '2026-12-06', { invoiceDay: 5 }, '2027-01-20'],
    ['the defaults (day 1, 15 days) mid-month', '2026-12-10', {}, '2027-01-16'],
    ['the defaults on the 1st itself', '2026-12-01', {}, '2027-01-16'],
    ['a month end, invoice day 28, the 31st', '2027-01-31', { invoiceDay: 28 }, '2027-03-15'],
    ['the end of February, invoice day 28, the 28th', '2027-02-28', { invoiceDay: 28 }, '2027-04-12'],
    ['the end of the financial year', '2027-03-31', {}, '2027-04-16'],
    ['an offset of 0', '2026-12-10', { dueOffsetDays: 0 }, '2027-01-01'],
    ['an offset of 90', '2026-12-10', { dueOffsetDays: 90 }, '2027-04-01'],
  ] as const)('OQ-215: %s (%s) is due %s', (_label, today, over, expected) => {
    expect(due(today, over)).toBe(expected);
  });

  it.each([
    ['quarterly, inside the first quarter of the year', '2026-05-10', 'quarterly', '2026-07-16'],
    ['quarterly, before its invoice day', '2026-07-01', 'quarterly', '2026-10-16'],
    ['half-yearly', '2026-05-10', 'half_yearly', '2026-10-16'],
    ['yearly', '2026-05-10', 'yearly', '2027-04-16'],
  ] as const)('OQ-215 / BIL-04: %s (%s) follows the cycle: due %s', (_label, today, cycle, expected) => {
    expect(due(today, { cycle })).toBe(expected);
  });

  it('OQ-215: a quarterly period not yet issued (the invoice day later in its first month) is the next one', () => {
    expect(due('2026-07-02', { cycle: 'quarterly', invoiceDay: 5 })).toBe('2026-07-20');
  });

  it('OQ-81: a setting outside its range is refused (RangeError), never guessed', () => {
    expect(() => due('2026-12-10', { invoiceDay: 29 })).toThrow(RangeError);
    expect(() => due('2026-12-10', { dueOffsetDays: 91 })).toThrow(RangeError);
  });
});

describe("R26 / OQ-281 the invoice day itself: before or after that period's recurring run started", () => {
  it.each([
    ['before the invoice day (no run can have started)', '2026-12-04', { invoiceDay: 5 }, false, '2026-12-20'],
    [
      'before the invoice day, a run of the period already started early',
      '2026-12-04',
      { invoiceDay: 5 },
      true,
      '2026-12-20',
    ],
    [
      'on the invoice day, no run for the period started: that period',
      '2026-12-05',
      { invoiceDay: 5 },
      false,
      '2026-12-20',
    ],
    [
      'on the invoice day, the run for the period started: the next',
      '2026-12-05',
      { invoiceDay: 5 },
      true,
      '2027-01-20',
    ],
    [
      'after the invoice day, no run started: the day has passed, the next',
      '2026-12-06',
      { invoiceDay: 5 },
      false,
      '2027-01-20',
    ],
    ['the defaults on the 1st, no run yet', '2026-12-01', {}, false, '2026-12-16'],
    ['the defaults on the 1st, the run started', '2026-12-01', {}, true, '2027-01-16'],
    [
      'month end: invoice day 28 on 28 February, no run yet',
      '2027-02-28',
      { invoiceDay: 28, dueOffsetDays: 5 },
      false,
      '2027-03-05',
    ],
    [
      'month end: invoice day 28 on 28 February, the run started',
      '2027-02-28',
      { invoiceDay: 28, dueOffsetDays: 5 },
      true,
      '2027-04-02',
    ],
    [
      'month end: invoice day 28 on 31 January, no run (the day has passed)',
      '2027-01-31',
      { invoiceDay: 28 },
      false,
      '2027-03-15',
    ],
    ['the financial year turns: 1 April, no run yet', '2027-04-01', {}, false, '2027-04-16'],
  ] as const)('R26 / OQ-281: %s (%s): due %s', (_label, day, over, started, expected) => {
    expect(due(day, over, started)).toBe(expected);
  });

  it.each([
    ["quarterly, the quarter's invoice day, no run yet", '2026-07-01', 'quarterly', false, '2026-07-16'],
    ["quarterly, the quarter's invoice day, the run started", '2026-07-01', 'quarterly', true, '2026-10-16'],
    [
      'quarterly, the second month of the quarter (the invoice day has passed)',
      '2026-08-01',
      'quarterly',
      false,
      '2026-10-16',
    ],
    ['half-yearly, its invoice day, no run yet', '2026-10-01', 'half_yearly', false, '2026-10-16'],
    ['yearly, its invoice day, the run started', '2026-04-01', 'yearly', true, '2027-04-16'],
    ['yearly, mid-year (a long term: the next yearly cycle)', '2026-11-20', 'yearly', false, '2027-04-16'],
  ] as const)(
    'R26 / OQ-281 / BIL-04: a non-monthly cycle, %s (%s): due %s',
    (_label, day, cycle, started, expected) => {
      expect(due(day, { cycle }, started)).toBe(expected);
    },
  );
});
