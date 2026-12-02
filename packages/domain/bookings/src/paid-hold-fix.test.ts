import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import {
  bookingChargeSnapshot,
  cancelBooking,
  createBooking,
  holdSecondsLeft,
  orderableHold,
  type Booking,
  type BookingChargeFacts,
  type BookingChargeSnapshot,
  type HoldPayment,
  type NewBookingInput,
} from './index';
import { slotGrid } from './slots';

/**
 * I6 slice 3 fix pass, domain (BKG-04, BKG-08, BR-BKG-05, OQ-210, OQ-216, OQ-217, OQ-218, R16). F2: a held booking has received
 * no money, so cancelling it (by the consumer, staff or the property) records a refund of 0; tier refunds apply only once money
 * was received (slice 5). F5 (owner ruling R16): a paid selection whose total is 0 after round-off cannot be posted: 422
 * BOOKING_CHARGE_NOT_POSTABLE with reason `amount_not_postable`, at quote and at hold. F3 (OQ-218): the seconds left on a hold,
 * floored to whole seconds and never below 0, from the injected clock. Synthetic values only.
 */
const KOLKATA = 'Asia/Kolkata';
const GRID = slotGrid(
  [parseLocalDate('2026-12-14')],
  [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }],
  60,
  0,
  KOLKATA,
);
const SLOT = GRID[1]!;
const ids = {
  id: '0195f3a0-0000-7000-8000-000000000401',
  tenantId: '0195f3a0-0000-7000-8000-0000000004aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000004bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000004cc',
  unitId: '0195f3a0-0000-7000-8000-0000000004dd',
  memberId: '0195f3a0-0000-7000-8000-0000000004ee',
};
const HEAD = '0195f3a0-0000-7000-8000-0000000004c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000004e1';
const NOW = new Date('2026-12-01T04:30:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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
  startsAt: SLOT.startsAt,
  endsAt: SLOT.endsAt,
  blockedUntil: SLOT.blockedUntil,
  headCount: 1,
  exclusive: true,
  approvalMode: 'auto_confirm',
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  totalMinor: 677_000n,
  currency: 'INR',
  termsHash: 'c'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: [
    { hoursBefore: 48, refundPercent: 100 },
    { hoursBefore: 0, refundPercent: 0 },
  ],
  createdByKind: 'consumer',
  payment: online(),
  ...over,
});
const held = (): Booking => {
  const r = createBooking(base());
  if (!r.ok) throw new Error(`fixture: ${r.error.code}`);
  return r.value;
};

describe('F2 / OQ-210 / OQ-216 cancelling a held booking refunds nothing (no money was received)', () => {
  // Well before the start: the stored tiers would refund the whole fee and the deposit of a paid booking.
  const early = new Date(SLOT.startsAt.getTime() - 72 * HOUR);

  it.each([
    ['consumer', null],
    ['staff', 'Asked by the resident'],
    ['property', 'Closed for repairs'],
  ] as const)('BKG-08 / BR-BKG-05: a held paid booking cancelled by the %s records refund 0', (initiator, reason) => {
    const b = held();
    expect(b.status).toBe('held');
    const r = cancelBooking(b, { initiator, reason, now: early, expectedVersion: 1 });
    expect(r.ok, JSON.stringify(!r.ok && r.error)).toBe(true);
    if (!r.ok) return;
    expect(r.value.status).toBe('cancelled');
    expect(r.value.refundMinor).toBe(0n);
    expect(r.value.cancelInitiator).toBe(initiator);
  });

  it('BR-BKG-05: a confirmed paid booking still refunds by the stored tiers (unchanged)', () => {
    const confirmed = { ...held(), status: 'confirmed' as const, holdExpiresAt: null };
    const r = cancelBooking(confirmed, { initiator: 'consumer', reason: null, now: early, expectedVersion: 1 });
    expect(r.ok && r.value.refundMinor).toBe(150_000n + 27_000n + 500_000n);
  });
});

describe('F5 / R16 a paid total of 0 after round-off cannot be posted', () => {
  /** A fee of 0.40 at 18 per cent (tax 0.07) whose round-off of -0.47 takes the total to 0. */
  const zero = (over: Partial<BookingChargeFacts> = {}): BookingChargeFacts => ({
    chargeHeadId: HEAD,
    taxRateBp: 1800,
    collectingEntityId: ENTITY,
    fee: { amountMinor: 40n, taxMinor: 7n, hsnSac: '999652', description: 'Amenity booking' },
    depositMinor: 0n,
    taxMinor: 7n,
    roundOffEnabled: true,
    roundOffMinor: -47n,
    totalMinor: 0n,
    currency: 'INR',
    ...over,
  });

  it('R16: the snapshot of a paid fee whose total rounds to 0 is 422 BOOKING_CHARGE_NOT_POSTABLE, reason amount_not_postable', () => {
    const r = bookingChargeSnapshot({ feeMinor: 40n, depositMinor: 0n, chargeHeadId: HEAD, charge: zero() });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
    expect(r.error.details).toEqual([expect.objectContaining({ field: 'reason', code: 'amount_not_postable' })]);
  });

  it('R16: a deposit alone that rounds to 0 is refused the same way', () => {
    const r = bookingChargeSnapshot({
      feeMinor: 0n,
      depositMinor: 30n,
      chargeHeadId: null,
      charge: zero({
        chargeHeadId: null,
        taxRateBp: 0,
        fee: null,
        depositMinor: 30n,
        taxMinor: 0n,
        roundOffMinor: -30n,
      }),
    });
    expect(!r.ok && r.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
  });

  it('R16: a total of one rupee after round-off is a snapshot as before', () => {
    const r = bookingChargeSnapshot({
      feeMinor: 80n,
      depositMinor: 0n,
      chargeHeadId: HEAD,
      charge: zero({
        fee: { amountMinor: 80n, taxMinor: 14n, hsnSac: '999652', description: 'Amenity booking' },
        taxMinor: 14n,
        roundOffMinor: 6n,
        totalMinor: 100n,
      }),
    });
    expect(r.ok && r.value?.totalMinor).toBe(100n);
  });

  it('R16: a hold is never stored with a total of 0 (BOOKING_CHARGE_NOT_POSTABLE, amount_not_postable)', () => {
    const charge: BookingChargeSnapshot = {
      ...CHARGE,
      feeMinor: 40n,
      taxMinor: 7n,
      depositMinor: 0n,
      roundOffMinor: -47n,
      totalMinor: 0n,
    };
    const r = createBooking(
      base({ feeMinor: 40n, taxMinor: 7n, depositMinor: 0n, totalMinor: 0n, payment: online({ charge }) }),
    );
    expect(!r.ok && r.error).toMatchObject({
      code: 'BOOKING_CHARGE_NOT_POSTABLE',
      details: [{ field: 'reason', code: 'amount_not_postable' }],
    });
  });
});

describe('F3 / OQ-218 the seconds left on a hold', () => {
  const expires = new Date(NOW.getTime() + 10 * MINUTE);

  it('OQ-218: whole seconds, rounded down, from the injected clock', () => {
    expect(holdSecondsLeft(expires, new Date(expires.getTime() - 2_500))).toBe(2);
    expect(holdSecondsLeft(expires, new Date(expires.getTime() - 600))).toBe(0);
    expect(holdSecondsLeft(expires, NOW)).toBe(600);
  });

  it('OQ-218: never below 0 at or after the expiry instant', () => {
    expect(holdSecondsLeft(expires, expires)).toBe(0);
    expect(holdSecondsLeft(expires, new Date(expires.getTime() + 5 * MINUTE))).toBe(0);
  });

  it('OQ-218: the order of a live hold answers the same whole seconds', () => {
    const r = orderableHold(held(), new Date(expires.getTime() - 2_500));
    expect(r.ok && r.value.remainingSeconds).toBe(2);
  });
});
