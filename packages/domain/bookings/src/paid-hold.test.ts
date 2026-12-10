import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { computeAvailability, type ActiveBooking } from './availability';
import {
  BookingErrorCodes,
  createBooking,
  orderableHold,
  PAYMENT_OPTIONS,
  type Booking,
  type BookingChargeSnapshot,
  type HoldPayment,
  type NewBookingInput,
} from './index';
import { slotGrid } from './slots';

/**
 * I6 slice 3 domain (BKG-04, BR-BKG-01, BR-BKG-08, OQ-40, OQ-218, OQ-229, OQ-235). A consumer's paid selection with the
 * `online` option is held for the property's hold minutes from the transaction's injected clock, with the charge snapshot the
 * quote priced (never recomputed) and the day it was priced on; every other option is still the interim 422
 * PAID_BOOKING_NOT_AVAILABLE until its slice (account credit slice 4, offline and add to invoice slice 6), and staff cannot
 * open an online hold. The payment order may be opened only for a live online hold: the remaining hold is the client's
 * checkout timeout (OQ-218); a lapsed or expired hold is HOLD_EXPIRED (409); anything else is INVALID_STATE. Synthetic values.
 */
const KOLKATA = 'Asia/Kolkata';
const DAY = parseLocalDate('2026-12-14'); // Monday, IST
const ids = {
  id: '0195f3a0-0000-7000-8000-000000000301',
  tenantId: '0195f3a0-0000-7000-8000-0000000003aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000003bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000003cc',
  unitId: '0195f3a0-0000-7000-8000-0000000003dd',
  memberId: '0195f3a0-0000-7000-8000-0000000003ee',
};
const HEAD = '0195f3a0-0000-7000-8000-0000000003c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000003e1';
const GRID = slotGrid([DAY], [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }], 60, 0, KOLKATA);
const SLOT_10 = GRID[1]!;
/** The injected clock of the insert transaction: 10:00 IST on 1 December. */
const NOW = new Date('2026-12-01T04:30:00Z');
const MINUTE = 60_000;
const SNAPSHOT = { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' } as const;

/** Fee 1,500.00 at 18 per cent, deposit 5,000.00, round-off on (+0 here), total 6,770.00 (the seeded Party Hall). */
const CHARGE: BookingChargeSnapshot = {
  chargeHeadId: HEAD,
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: ENTITY,
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
};

const online = (over: Partial<HoldPayment> = {}): HoldPayment => ({
  option: 'online',
  charge: CHARGE,
  pricedOn: '2026-12-01',
  now: NOW,
  holdMinutes: 10,
  ...over,
});

const base = (over: Partial<NewBookingInput> = {}): NewBookingInput => ({
  ...ids,
  startsAt: SLOT_10.startsAt,
  endsAt: SLOT_10.endsAt,
  blockedUntil: SLOT_10.blockedUntil,
  headCount: 1,
  exclusive: true,
  approvalMode: 'auto_confirm',
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  totalMinor: 677_000n,
  currency: 'INR',
  termsHash: 'b'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { ...SNAPSHOT },
  cancellationTiers: [
    { hoursBefore: 48, refundPercent: 100 },
    { hoursBefore: 0, refundPercent: 0 },
  ],
  createdByKind: 'consumer',
  payment: online(),
  ...over,
});

const held = (over: Partial<NewBookingInput> = {}): Booking => {
  const r = createBooking(base(over));
  if (!r.ok) throw new Error(`fixture: ${r.error.code}`);
  return r.value;
};

describe('BKG-04 a consumer paid online selection is held for the hold minutes (I6 slice 3)', () => {
  it('BKG-04: the online paid hold is `held` until now + holdMinutes from the injected clock, with the charge snapshot and its priced day', () => {
    const r = createBooking(base());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.status).toBe('held');
    expect(r.value.holdExpiresAt).toEqual(new Date(NOW.getTime() + 10 * MINUTE));
    expect(r.value.paymentOption).toBe('online');
    expect(r.value.charge).toEqual(CHARGE);
    expect(r.value.pricedOn).toBe('2026-12-01');
    expect([r.value.feeMinor, r.value.taxMinor, r.value.depositMinor]).toEqual([150_000n, 27_000n, 500_000n]);
    expect(r.value.refundMinor).toBe(0n);
    expect(r.value.version).toBe(1);
  });

  it('BKG-04: the hold minutes are the stored property setting (1 to 60), never a constant', () => {
    expect(held({ payment: online({ holdMinutes: 1 }) }).holdExpiresAt).toEqual(new Date(NOW.getTime() + MINUTE));
    expect(held({ payment: online({ holdMinutes: 60 }) }).holdExpiresAt).toEqual(new Date(NOW.getTime() + 60 * MINUTE));
    for (const holdMinutes of [0, 61, 1.5]) {
      const r = createBooking(base({ payment: online({ holdMinutes }) }));
      expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'holdMinutes' }] });
    }
  });

  it('BKG-04 / OQ-207: a paid hold of a staff-approval amenity is still `held` (approval waits for the payment, slice 4)', () => {
    expect(held({ approvalMode: 'staff_approval' }).status).toBe('held');
  });

  it('BKG-04 / OQ-230: the priced day is a calendar date', () => {
    const r = createBooking(base({ payment: online({ pricedOn: '1 Dec 2026' }) }));
    expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'pricedOn' }] });
  });

  it('BR-BKG-08 / OQ-229: the stored snapshot must be the charge the quote priced (fee, tax, deposit, total); anything else is BOOKING_CHARGE_INVARIANT', () => {
    for (const charge of [
      { ...CHARGE, feeMinor: 150_001n },
      { ...CHARGE, taxMinor: 27_001n },
      { ...CHARGE, depositMinor: 1n },
      { ...CHARGE, totalMinor: 677_001n },
    ]) {
      const r = createBooking(base({ payment: online({ charge }) }));
      expect(!r.ok && r.error.code).toBe(BookingErrorCodes.BOOKING_CHARGE_INVARIANT);
    }
    const none = createBooking(base({ payment: online({ charge: null }) }));
    expect(!none.ok && none.error.code).toBe(BookingErrorCodes.BOOKING_CHARGE_INVARIANT);
  });
});

describe('OQ-40 the interim refusal stays for every option not built yet', () => {
  it('OQ-40: the payment options are online, offline, account credit and add to invoice', () => {
    expect([...PAYMENT_OPTIONS]).toEqual(['online', 'offline', 'account_credit', 'add_to_invoice']);
  });

  // A6 (I6 slice 4, OQ-213): account_credit opens a hold now (see payment-arrival.test.ts); offline and add to invoice stay.
  it.each(['offline', 'add_to_invoice'] as const)(
    'OQ-40: a paid selection with option %s is still 422 PAID_BOOKING_NOT_AVAILABLE, stating the total',
    (option) => {
      const r = createBooking(base({ payment: online({ option }) }));
      expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
      expect(!r.ok && r.error.details).toEqual([{ totalMinor: '677000' }]);
    },
  );

  it('OQ-40: a paid selection that names no option keeps the interim refusal unchanged', () => {
    const r = createBooking(base({ payment: undefined }));
    expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
    expect(!r.ok && r.error.details).toEqual([{ totalMinor: '677000' }]);
  });

  it('OQ-40: staff cannot open an online hold for a member (staff options arrive with slice 6)', () => {
    const r = createBooking(base({ createdByKind: 'staff' }));
    expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
  });

  it('BKG-03: a free selection takes no payment option (400 on paymentOption); without one it is confirmed as in I3', () => {
    const free = { feeMinor: 0n, taxMinor: 0n, depositMinor: 0n, totalMinor: 0n };
    const r = createBooking(base({ ...free, payment: online({ charge: null }) }));
    expect(!r.ok && r.error).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ field: 'paymentOption' }] });
    const ok = createBooking(base({ ...free, payment: undefined }));
    expect(ok.ok && ok.value.status).toBe('confirmed');
    expect(ok.ok && ok.value.holdExpiresAt).toBeNull();
  });
});

describe('BKG-04 / OQ-218 the payment order of a held booking', () => {
  it('OQ-218: a live online hold is orderable; the client checkout timeout is the remaining hold in whole seconds', () => {
    const b = held();
    const r = orderableHold(b, new Date(NOW.getTime() + 4 * MINUTE + 500));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({
      totalMinor: 677_000n,
      collectingEntityId: ENTITY,
      holdExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
      remainingSeconds: 359,
    });
  });

  it('BKG-04: at the hold expiry instant, after it, or with less than a second left, the order is 409 HOLD_EXPIRED', () => {
    const b = held();
    for (const at of [10 * MINUTE, 10 * MINUTE + 1, 10 * MINUTE - 999]) {
      const r = orderableHold(b, new Date(NOW.getTime() + at));
      expect(!r.ok && r.error.code).toBe(BookingErrorCodes.HOLD_EXPIRED);
    }
    const expired = { ...b, status: 'expired' as const };
    expect(!orderableHold(expired, NOW).ok && orderableHold(expired, NOW)).toMatchObject({
      error: { code: 'HOLD_EXPIRED' },
    });
  });

  it.each(['confirmed', 'pending_approval', 'cancelled', 'rejected'] as const)(
    'BKG-04: a %s booking has no order to open (409 INVALID_STATE)',
    (status) => {
      const r = orderableHold({ ...held(), status }, NOW);
      expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    },
  );

  it('BKG-04: a booking without an online payment (free, or any other option) has no order to open (409 INVALID_STATE)', () => {
    const free = createBooking(base({ feeMinor: 0n, taxMinor: 0n, depositMinor: 0n, totalMinor: 0n, payment: null }));
    if (!free.ok) throw new Error('fixture');
    const r = orderableHold({ ...free.value, status: 'held', holdExpiresAt: new Date(NOW.getTime() + MINUTE) }, NOW);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    const other = orderableHold({ ...held(), paymentOption: 'account_credit' }, NOW);
    expect(!other.ok && other.error.code).toBe('INVALID_STATE');
  });
});

describe('BKG-04 a lapsed paid hold frees its slot before the sweep (simulated clock)', () => {
  const slotState = (b: Booking, now: Date) => {
    const active: ActiveBooking = {
      startsAt: b.startsAt,
      blockedUntil: b.blockedUntil,
      headCount: b.headCount,
      status: b.status,
      holdExpiresAt: b.holdExpiresAt,
      exclusive: b.exclusive,
    };
    return computeAvailability({
      slots: [SLOT_10],
      now,
      zone: KOLKATA,
      mode: 'exclusive',
      capacity: 1,
      status: 'active',
      limits: { advanceWindowDays: 30, minNoticeMinutes: 60 },
      blackouts: [],
      bookings: [active],
    })[0]!.state;
  };

  it('BKG-04: the held slot is taken for 10 minutes and free from the expiry instant, while the row is still `held`', () => {
    const b = held();
    expect(slotState(b, new Date(NOW.getTime() + 9 * MINUTE + 59_999))).toBe('taken');
    expect(slotState(b, new Date(NOW.getTime() + 10 * MINUTE))).toBe('free');
    expect(b.status).toBe('held');
  });
});
