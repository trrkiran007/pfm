import { describe, expect, it } from 'vitest';
import { NotificationRequestedPayloadSchema } from './communications';

/**
 * I7 slice 0 fix pass, owner ruling OQ-341 (R2): template data is an allowlist by key suffix, with no key denylist.
 * `*Id` UUID; `*Minor` digit string; `*At` ISO datetime; `*Date` YYYY-MM-DD; `*Hours`, `*Count`, `*Version` non-negative integer;
 * any other key a lower-case code. `null` stands for an absent fact under any key (the I3 to I6 notifiers send it today).
 */
const ID = '0195f3a0-0000-7000-8000-000000000001';
const base = {
  templateKey: 'booking.confirmed',
  idempotencyKey: ID,
  recipient: { kind: 'member', memberId: ID },
  channel: null,
  unitId: null,
};
const ok = (data: Record<string, unknown>) => NotificationRequestedPayloadSchema.safeParse({ ...base, data }).success;

/** Every data key set the I3 to I6 notifiers send today, with realistic synthetic values (taken from the notifiers' code). */
const TODAY: Record<string, Record<string, unknown>> = {
  'receivables.invoice.issued (receivables notifier)': { invoiceId: ID, dueDate: '2026-12-15', totalMinor: '1250000' },
  'receivables.receipt.* (receivables notifier)': { receiptId: ID, state: 'provisional', receiptVersion: 2 },
  'receivables.receipt.duplicate (receivables notifier)': { receiptId: ID, reprintId: ID },
  'receivables.payment.paid-meanwhile (receivables notifier)': { paymentId: ID, advanceMinor: '50000' },
  'booking.* (booking notifier, all optional facts present)': {
    bookingId: ID,
    amenityId: ID,
    startsAt: '2026-12-05T12:30:00.000Z',
    endsAt: '2026-12-05T16:30:00.000Z',
    cancelInitiator: 'consumer',
    refundMinor: '0',
    offsetHours: 24,
  },
  'booking.* (booking notifier, optional facts null)': {
    bookingId: ID,
    amenityId: ID,
    startsAt: '2026-12-05T12:30:00Z',
    endsAt: '2026-12-05T16:30:00Z',
    cancelInitiator: null,
    refundMinor: null,
    offsetHours: null,
  },
  'booking.payment_unplaced (payment saga)': { bookingId: ID, paymentId: ID, amountMinor: '250000' },
  'booking.refund_credited (payment saga)': {
    bookingId: ID,
    requestedMinor: '100000',
    creditedMinor: '100000',
    appliedMinor: '0',
  },
  'booking.deposit_released (payment saga)': {
    bookingId: ID,
    requestedMinor: '300000',
    creditedMinor: '300000',
    appliedMinor: '0',
    heldMinor: '500000',
    deductedMinor: '200000',
  },
  'booking.deposit_forfeited (payment saga)': { bookingId: ID, heldMinor: '500000', deductedMinor: '500000' },
};

describe('OQ-341 the data the I3 to I6 notifiers send today passes the allowlist', () => {
  it.each(Object.entries(TODAY))('OQ-341: %s', (_name, data) => {
    expect(NotificationRequestedPayloadSchema.safeParse({ ...base, data }).error?.issues ?? []).toEqual([]);
  });
});

describe('OQ-341 each suffix has its own shape', () => {
  it('OQ-341: *Id is a lower-case UUID', () => {
    expect(ok({ bookingId: ID })).toBe(true);
    for (const v of ['b-1', ID.toUpperCase(), 'INV-2026-27-0001', 7])
      expect(ok({ bookingId: v }), String(v)).toBe(false);
  });

  it('OQ-341: *Minor is a canonical non-negative digit string', () => {
    for (const v of ['0', '1250000']) expect(ok({ totalMinor: v }), v).toBe(true);
    for (const v of ['-1', '01', '12.50', 1250000, '1e5']) expect(ok({ totalMinor: v }), String(v)).toBe(false);
  });

  it('OQ-341: *At is an ISO datetime and *Date a real calendar date', () => {
    expect(ok({ startsAt: '2026-12-05T12:30:00.000Z' })).toBe(true);
    for (const v of ['2026-12-05', 'yesterday', '2026-12-05 12:30']) expect(ok({ startsAt: v }), v).toBe(false);
    expect(ok({ dueDate: '2026-02-28' })).toBe(true);
    for (const v of ['2026-02-30', '28-02-2026', '2026-02-28T00:00:00Z']) expect(ok({ dueDate: v }), v).toBe(false);
  });

  it('OQ-341: *Hours, *Count and *Version are non-negative integers; a fractional or negative number is refused', () => {
    for (const data of [{ offsetHours: 24 }, { headCount: 0 }, { receiptVersion: 3 }]) expect(ok(data)).toBe(true);
    for (const data of [
      { offsetHours: 1.5 },
      { headCount: -1 },
      { receiptVersion: 2.25 },
      { headCount: '4' },
      { offsetHours: Number.NaN },
    ])
      expect(ok(data), JSON.stringify(data)).toBe(false);
  });

  it('OQ-341: any other key is a lower-case code; a number or boolean there is refused', () => {
    for (const v of ['consumer', 'provisional', 'not_decided_before_start']) expect(ok({ state: v }), v).toBe(true);
    for (const v of ['Consumer', 'payment-failed', '', 'a'.repeat(65), 3, true])
      expect(ok({ state: v }), String(v)).toBe(false);
  });

  it('OQ-341: null is an absent fact under any key', () => {
    expect(
      ok({ bookingId: null, refundMinor: null, startsAt: null, dueDate: null, headCount: null, state: null }),
    ).toBe(true);
  });
});

describe('OQ-341 / CLAUDE.md section 10 personal and document values under neutral keys are refused by shape', () => {
  it('CLAUDE.md section 10: an E.164 number under a neutral key', () => {
    expect(ok({ code: '+919800000000' })).toBe(false);
    expect(ok({ contact: '+919800000000' })).toBe(false);
  });

  it('ADR-0008: an invoice-number-shaped value under a neutral key or an id key', () => {
    expect(ok({ ref: 'INV-2026-27-0001' })).toBe(false);
    expect(ok({ invoiceId: 'INV-2026-27-0001' })).toBe(false);
    expect(ok({ ref: 'inv_2026_27_0001' })).toBe(true); // a lower-case code is allowed by the ruling (no denylist)
  });

  it('OQ-331: a six-digit value under a neutral key (an OTP shape)', () => {
    expect(ok({ code: '123456' })).toBe(false);
    expect(ok({ pin: '004213' })).toBe(false);
  });

  it('CLAUDE.md section 10: a fractional or negative number under a counting key', () => {
    expect(ok({ guestCount: 2.5 })).toBe(false);
    expect(ok({ guestCount: -3 })).toBe(false);
  });
});
