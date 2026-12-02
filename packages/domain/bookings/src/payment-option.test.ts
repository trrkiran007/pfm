import { describe, expect, it } from 'vitest';
import { switchPaymentOption, type Booking, type BookingChargeSnapshot } from './index';

/**
 * I6 slice 4 fix F13 (owner ruling R14, OQ-253, OQ-248): the guarded switch of a held paid booking between `online` and
 * `account_credit`. The domain decides the booking side only: a live hold (the injected clock, a whole second left), a consumer's
 * paid booking whose option is one of the two, a change to the other one; the charge snapshot and the money never move. The
 * application adds what the domain cannot see (the booker, no `booking_payment` row, Receivables reports no order and no
 * reservation). Pure; synthetic values.
 */
const NOW = new Date('2026-12-01T04:30:00Z');
const MINUTE = 60_000;
const START = new Date('2026-12-14T04:30:00Z');
const CHARGE: BookingChargeSnapshot = {
  chargeHeadId: '0195f3a0-0000-7000-8000-0000000004c1',
  taxRateBp: 1800,
  hsnSac: '999652',
  lineDescription: 'Amenity booking',
  roundOffEnabled: true,
  collectingEntityId: '0195f3a0-0000-7000-8000-0000000004e1',
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  roundOffMinor: 0n,
  totalMinor: 677_000n,
};
const held = (over: Partial<Booking> = {}): Booking => ({
  id: '0195f3a0-0000-7000-8000-000000000401',
  tenantId: '0195f3a0-0000-7000-8000-0000000004aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000004bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000004cc',
  unitId: '0195f3a0-0000-7000-8000-0000000004dd',
  memberId: '0195f3a0-0000-7000-8000-0000000004ee',
  startsAt: START,
  endsAt: new Date(START.getTime() + 60 * MINUTE),
  blockedUntil: new Date(START.getTime() + 60 * MINUTE),
  headCount: 1,
  exclusive: true,
  status: 'held',
  holdExpiresAt: new Date(NOW.getTime() + 10 * MINUTE),
  feeMinor: 150_000n,
  taxMinor: 27_000n,
  depositMinor: 500_000n,
  refundMinor: 0n,
  currency: 'INR',
  termsHash: 'b'.repeat(64),
  canonicalTerms: '{"v":2}',
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: [{ hoursBefore: 0, refundPercent: 0 }],
  createdByKind: 'consumer',
  decisionReason: null,
  cancelInitiator: null,
  cancelReason: null,
  version: 3,
  paymentOption: 'online',
  charge: CHARGE,
  pricedOn: '2026-12-01',
  paymentReversedAt: null,
  ...over,
});

describe('R14 / OQ-253 the guarded switch of a held booking between online and account credit', () => {
  it('R14 / OQ-253: a live online hold switches to account_credit (and back); only the option and the version move', () => {
    const b = held();
    const r = switchPaymentOption(b, 'account_credit', NOW);
    expect(r.ok && r.value).toEqual({ ...b, paymentOption: 'account_credit', version: 4 });
    const back = switchPaymentOption(held({ paymentOption: 'account_credit' }), 'online', NOW);
    expect(back.ok && back.value.paymentOption).toBe('online');
    expect(back.ok && back.value.charge).toEqual(CHARGE);
    expect(back.ok && back.value.holdExpiresAt).toEqual(b.holdExpiresAt);
  });

  it('R14 / BKG-04: a lapsed hold (under a whole second left) or an expired one is HOLD_EXPIRED', () => {
    for (const b of [
      held({ holdExpiresAt: new Date(NOW.getTime() + 999) }),
      held({ holdExpiresAt: NOW }),
      held({ status: 'expired' }),
    ]) {
      const r = switchPaymentOption(b, 'account_credit', NOW);
      expect(!r.ok && r.error.code).toBe('HOLD_EXPIRED');
    }
  });

  it.each(['pending_approval', 'confirmed', 'checked_in', 'completed', 'no_show', 'cancelled', 'rejected'] as const)(
    'R14: a %s booking cannot switch (INVALID_STATE)',
    (status) => {
      const r = switchPaymentOption(held({ status }), 'account_credit', NOW);
      expect(!r.ok && r.error.code).toBe('INVALID_STATE');
    },
  );

  it('R14: a free booking, an offline or add-to-invoice option, the same option or a staff hold cannot switch (INVALID_STATE)', () => {
    const cases: [Booking, 'online' | 'account_credit'][] = [
      [held({ charge: null, paymentOption: null }), 'account_credit'],
      [held({ paymentOption: 'offline' }), 'online'],
      [held({ paymentOption: 'add_to_invoice' }), 'account_credit'],
      [held(), 'online'],
      [held({ paymentOption: 'account_credit' }), 'account_credit'],
      [held({ createdByKind: 'staff' }), 'account_credit'],
    ];
    for (const [b, to] of cases) {
      const r = switchPaymentOption(b, to, NOW);
      expect(!r.ok && r.error.code, `${b.paymentOption} -> ${to}`).toBe('INVALID_STATE');
    }
  });

  it('R14: an option other than online or account_credit is never a target (INVALID_STATE)', () => {
    const r = switchPaymentOption(held(), 'offline' as never, NOW);
    expect(!r.ok && r.error.code).toBe('INVALID_STATE');
  });
});
