/**
 * I5 slice 7 (PAY-10, OQ-99): the stable codes of the daily collection summary, per status, and a synthetic example.
 */
const PROPERTY = '0196f4e0-7777-7fff-8aaa-000000000001';
const ACCOUNTANT = '0196f4e0-7777-7fff-8aaa-000000000025';
const FRONT_DESK = '0196f4e0-7777-7fff-8aaa-000000000028';
const PAYMENT_REVERSED = '0196f4e0-7777-7fff-8aaa-000000000031';
const PAYMENT_PENDING = '0196f4e0-7777-7fff-8aaa-000000000032';

const zero = { count: 0, amountMinor: 0 };
const fig = (
  collected: number,
  count: number,
  reversed = 0,
  rcount = 0,
  pending = 0,
  pcount = 0,
  cheques = 0,
  ccount = 0,
) => ({
  collected: { count, amountMinor: collected },
  subjectToRealisation: { count: ccount, amountMinor: cheques },
  reversed: { count: rcount, amountMinor: reversed },
  netMinor: collected + reversed,
  pending: { count: pcount, amountMinor: pending },
});
const accountant = { kind: 'staff', userId: ACCOUNTANT, displayName: 'Synthetic Accountant' };
const frontDesk = { kind: 'staff', userId: FRONT_DESK, displayName: 'Synthetic Front Desk' };
const gateway = { kind: 'gateway', userId: null, displayName: null };

export const codes = {
  getDailyCollections: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    // Architect m7: more than 1000 reversal or pending lines on the day.
    422: ['COLLECTION_LINES_LIMIT'],
    429: ['RATE_LIMITED'],
  },
};

export const examples = {
  getDailyCollections: {
    response: {
      propertyId: PROPERTY,
      date: '2026-11-27',
      timezone: 'Asia/Kolkata',
      currency: 'INR' as const,
      totals: fig(318000, 7, -20000, 1, 2500000, 1, 75000, 2),
      byMode: [
        { mode: 'cash', ...fig(75000, 2, 0, 0, 2500000, 1) },
        { mode: 'cheque', ...fig(75000, 2, 0, 0, 0, 0, 75000, 2) },
        { mode: 'bank_transfer', ...fig(20000, 1, -20000, 1) },
        { mode: 'upi', ...fig(30000, 1) },
        {
          mode: 'demand_draft',
          collected: zero,
          subjectToRealisation: zero,
          reversed: zero,
          netMinor: 0,
          pending: zero,
        },
        { mode: 'online', ...fig(118000, 1) },
      ],
      byCollector: [
        { collector: accountant, ...fig(175000, 5, -20000, 1, 0, 0, 75000, 2) },
        { collector: frontDesk, ...fig(25000, 1, 0, 0, 2500000, 1) },
        { collector: gateway, ...fig(118000, 1) },
      ],
      cells: [
        { mode: 'cash', collector: accountant, ...fig(50000, 1) },
        { mode: 'cash', collector: frontDesk, ...fig(25000, 1, 0, 0, 2500000, 1) },
        { mode: 'cheque', collector: accountant, ...fig(75000, 2, 0, 0, 0, 0, 75000, 2) },
        { mode: 'bank_transfer', collector: accountant, ...fig(20000, 1, -20000, 1) },
        { mode: 'upi', collector: accountant, ...fig(30000, 1) },
        { mode: 'online', collector: gateway, ...fig(118000, 1) },
      ],
      reversals: [
        {
          paymentId: PAYMENT_REVERSED,
          mode: 'bank_transfer',
          collector: accountant,
          cause: 'payment_reversed',
          amountMinor: -20000,
        },
      ],
      pending: [{ paymentId: PAYMENT_PENDING, mode: 'cash', collector: frontDesk, amountMinor: 2500000 }],
    },
  },
};
