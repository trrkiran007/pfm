import { describe, expect, it } from 'vitest';
import {
  createBooking,
  REFUSED_HOLD_REASON,
  releaseRefusedHold,
  type Booking,
  type BookingChargeSnapshot,
  type NewBookingInput,
} from './index';

/**
 * I6 slice 6 fix pass domain (BKG-06, OQ-283 / owner ruling R28). When Receivables refuses a staff booking after its hold was
 * placed (the collecting entity changed, billing switched off, a payment that now needs approval, the booking closed, any other
 * refusal), the hold is released at once so the slot is never stranded: a held booking moves to `cancelled` by the system with a
 * refund of 0 (nothing was taken) and the stable system reason `settlement_refused`. A booking that already left `held` (expired,
 * cancelled, confirmed) is not moved. Pure; synthetic values.
 */
const HEAD = '0195f3a0-0000-7000-8000-0000000006c1';
const ENTITY = '0195f3a0-0000-7000-8000-0000000006e1';
const NOW = new Date('2026-12-01T04:30:00Z');
const MINUTE = 60_000;
const START = new Date('2026-12-14T04:30:00Z');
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
const input = (option: 'offline' | 'add_to_invoice'): NewBookingInput => ({
  id: '0195f3a0-0000-7000-8000-000000000601',
  tenantId: '0195f3a0-0000-7000-8000-0000000006aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000006bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000006cc',
  unitId: '0195f3a0-0000-7000-8000-0000000006dd',
  memberId: '0195f3a0-0000-7000-8000-0000000006ee',
  startsAt: START,
  endsAt: new Date(START.getTime() + 60 * MINUTE),
  blockedUntil: new Date(START.getTime() + 60 * MINUTE),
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
  amenitySnapshot: { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' },
  cancellationTiers: [
    { hoursBefore: 48, refundPercent: 100 },
    { hoursBefore: 0, refundPercent: 0 },
  ],
  createdByKind: 'staff',
  payment: { option, charge: CHARGE, pricedOn: '2026-12-01', now: NOW, holdMinutes: 10 },
});
const held = (option: 'offline' | 'add_to_invoice', over: Partial<Booking> = {}): Booking => {
  const r = createBooking(input(option));
  if (!r.ok) throw new Error(`fixture: ${r.error.code}`);
  return { ...r.value, ...over };
};

describe('OQ-283 / R28 a hold Receivables refused is released at once', () => {
  it('OQ-283: the stable system reason is settlement_refused', () => {
    expect(REFUSED_HOLD_REASON).toBe('settlement_refused');
  });

  it.each(['offline', 'add_to_invoice'] as const)(
    'OQ-283: a live %s hold moves to cancelled by the system, refund 0, no initiator, the version moved once',
    (option) => {
      const b = held(option);
      const r = releaseRefusedHold(b);
      expect(r).not.toBeNull();
      expect(r).toMatchObject({
        status: 'cancelled',
        refundMinor: 0n,
        cancelInitiator: null,
        cancelReason: null,
        version: b.version + 1,
      });
    },
  );

  it('OQ-283: a lapsed hold not yet swept (still held) is released too: the slot is freed now, not at the sweep', () => {
    const lapsed = held('offline', { holdExpiresAt: new Date(NOW.getTime() - MINUTE) });
    expect(releaseRefusedHold(lapsed)).toMatchObject({ status: 'cancelled', refundMinor: 0n });
  });

  it.each(['expired', 'cancelled', 'confirmed', 'pending_approval', 'rejected'] as const)(
    'OQ-283: a booking already %s is not moved (null)',
    (status) => {
      expect(releaseRefusedHold(held('add_to_invoice', { status }))).toBeNull();
    },
  );
});
