import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { computeAvailability, type ActiveBooking } from './availability';
import { checkAcceptedTerms, createBooking, decideSlotAvailability, type NewBookingInput } from './booking';
import { slotGrid } from './slots';
import type { SlotView } from './availability';

const KOLKATA = 'Asia/Kolkata';
const DAY = parseLocalDate('2026-11-23'); // Monday, IST
const ids = {
  id: '0195f3a0-0000-7000-8000-000000000001',
  tenantId: '0195f3a0-0000-7000-8000-0000000000aa',
  propertyId: '0195f3a0-0000-7000-8000-0000000000bb',
  amenityId: '0195f3a0-0000-7000-8000-0000000000cc',
  unitId: '0195f3a0-0000-7000-8000-0000000000dd',
  memberId: '0195f3a0-0000-7000-8000-0000000000ee',
};
const GRID = slotGrid([DAY], [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }], 60, 0, KOLKATA);
const NOW = new Date('2026-11-20T00:00:00Z');
const LIMITS = { advanceWindowDays: 30, minNoticeMinutes: 60 };
const SLOT_10 = GRID[1]!; // 10:00 to 11:00 IST
const SNAPSHOT = { mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0, approvalMode: 'auto_confirm' } as const;

const base = (over: Partial<NewBookingInput> = {}): NewBookingInput => ({
  ...ids,
  startsAt: SLOT_10.startsAt,
  endsAt: SLOT_10.endsAt,
  blockedUntil: SLOT_10.blockedUntil,
  headCount: 1,
  exclusive: true,
  approvalMode: 'auto_confirm',
  feeMinor: 0n,
  taxMinor: 0n,
  depositMinor: 0n,
  currency: 'INR',
  termsHash: 'a'.repeat(64),
  canonicalTerms: '{"v":1}',
  amenitySnapshot: { ...SNAPSHOT },
  cancellationTiers: [
    { hoursBefore: 24, refundPercent: 100 },
    { hoursBefore: 0, refundPercent: 0 },
  ],
  createdByKind: 'consumer',
  ...over,
});

describe('BKG-03 booking creation: confirm at once or wait for approval', () => {
  it('BKG-03: a free booking of an auto-confirm amenity is confirmed at once', () => {
    const r = createBooking(base());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.status).toBe('confirmed');
      expect(r.value.version).toBe(1);
      expect(r.value.refundMinor).toBe(0n);
    }
  });

  it('BKG-03: a free booking of a staff-approval amenity waits as pending_approval', () => {
    const r = createBooking(base({ approvalMode: 'staff_approval' }));
    expect(r.ok && r.value.status).toBe('pending_approval');
  });

  it('AMN-04 / OQ-40: a booking whose quote is non-zero is refused with PAID_BOOKING_NOT_AVAILABLE (422 until I6)', () => {
    const r = createBooking(base({ feeMinor: 50_000n }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
  });

  it('AMN-04 / OQ-40: a deposit alone also makes the booking paid and refused', () => {
    const r = createBooking(base({ depositMinor: 100_000n }));
    expect(!r.ok && r.error.code).toBe('PAID_BOOKING_NOT_AVAILABLE');
  });

  it('BR-BKG-01: an exclusive booking holds exactly one head', () => {
    const r = createBooking(base({ headCount: 2 }));
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });

  it('BR-BKG-02: a shared booking accepts several heads', () => {
    const r = createBooking(base({ exclusive: false, headCount: 4, amenitySnapshot: { ...SNAPSHOT, mode: 'shared' } }));
    expect(r.ok && r.value.headCount).toBe(4);
  });

  it('BR-MNY-01: money stays integer paise on the booking and the rule rejects a fractional head count', () => {
    const r = createBooking(
      base({ exclusive: false, headCount: 2.5, amenitySnapshot: { ...SNAPSHOT, mode: 'shared' } }),
    );
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });

  it('BR-BKG-08: the booking stores the terms hash and the amenity snapshot taken at creation', () => {
    const r = createBooking(base({ termsHash: 'b'.repeat(64), canonicalTerms: 'terms-at-creation' }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.termsHash).toBe('b'.repeat(64));
      expect(r.value.canonicalTerms).toBe('terms-at-creation');
      expect(r.value.amenitySnapshot).toEqual(SNAPSHOT);
      expect(r.value.blockedUntil).toEqual(SLOT_10.blockedUntil);
    }
  });

  it('BR-BKG-08: the booking snapshots the cancellation tiers it was created under', () => {
    const tiers = [
      { hoursBefore: 48, refundPercent: 100 },
      { hoursBefore: 0, refundPercent: 10 },
    ];
    const r = createBooking(base({ cancellationTiers: tiers }));
    expect(r.ok && r.value.cancellationTiers).toEqual(tiers);
  });

  it('BR-BKG-01: the blocked range covers the booking, so its end cannot be after the blocked end', () => {
    const bad = createBooking(
      base({ endsAt: new Date(SLOT_10.endsAt.getTime() + 60_000), blockedUntil: SLOT_10.endsAt }),
    );
    expect(!bad.ok && bad.error.code).toBe('VALIDATION_FAILED');
  });

  it('BR-BKG-01: a booking must end after it starts', () => {
    const bad = createBooking(base({ endsAt: SLOT_10.startsAt, blockedUntil: SLOT_10.startsAt }));
    expect(!bad.ok && bad.error.code).toBe('VALIDATION_FAILED');
  });

  it('BKG-06: a staff booking is recorded as created by staff', () => {
    const r = createBooking(base({ createdByKind: 'staff' }));
    expect(r.ok && r.value.createdByKind).toBe('staff');
  });
});

describe('BKG-02 terms acceptance (TERMS_NOT_ACCEPTED, TERMS_CHANGED)', () => {
  it('BKG-02: creation without an accepted terms hash is TERMS_NOT_ACCEPTED (400)', () => {
    const missing = checkAcceptedTerms(undefined, 'h1');
    expect(!missing.ok && missing.error.code).toBe('TERMS_NOT_ACCEPTED');
    const empty = checkAcceptedTerms('', 'h1');
    expect(!empty.ok && empty.error.code).toBe('TERMS_NOT_ACCEPTED');
  });

  it('BKG-02: an accepted hash that differs from the current terms is TERMS_CHANGED (409)', () => {
    const r = checkAcceptedTerms('old-hash', 'new-hash');
    expect(!r.ok && r.error.code).toBe('TERMS_CHANGED');
  });

  it('BKG-02: the same accepted hash passes', () => {
    expect(checkAcceptedTerms('same', 'same').ok).toBe(true);
  });
});

describe('BR-BKG-01 / BR-BKG-02 / BR-BKG-07 slot decisions at creation', () => {
  const avail = (over: Partial<Parameters<typeof computeAvailability>[0]> = {}): SlotView[] =>
    computeAvailability({
      slots: [SLOT_10],
      now: NOW,
      zone: KOLKATA,
      mode: 'exclusive',
      capacity: 1,
      status: 'active',
      limits: LIMITS,
      blackouts: [],
      bookings: [],
      ...over,
    });

  it('BR-BKG-01: a free exclusive slot is decided ok', () => {
    expect(decideSlotAvailability(avail(), { mode: 'exclusive', headCount: 1 }).ok).toBe(true);
  });

  it('BR-BKG-01: an exclusive slot taken by another booking is BOOKING_SLOT_TAKEN (409)', () => {
    const taken: ActiveBooking[] = [
      {
        startsAt: SLOT_10.startsAt,
        blockedUntil: SLOT_10.blockedUntil,
        headCount: 1,
        status: 'confirmed',
        holdExpiresAt: null,
        exclusive: true,
      },
    ];
    const r = decideSlotAvailability(avail({ bookings: taken }), { mode: 'exclusive', headCount: 1 });
    expect(!r.ok && r.error.code).toBe('BOOKING_SLOT_TAKEN');
  });

  it('BR-BKG-01: an expired hold does not take the slot (BKG-04)', () => {
    const lapsed: ActiveBooking[] = [
      {
        startsAt: SLOT_10.startsAt,
        blockedUntil: SLOT_10.blockedUntil,
        headCount: 1,
        status: 'held',
        holdExpiresAt: new Date('2026-11-19T00:00:00Z'),
        exclusive: true,
      },
    ];
    expect(decideSlotAvailability(avail({ bookings: lapsed }), { mode: 'exclusive', headCount: 1 }).ok).toBe(true);
  });

  it('BR-BKG-02: a shared slot with fewer seats left than requested is CAPACITY_EXCEEDED (422)', () => {
    const full: ActiveBooking[] = [
      {
        startsAt: SLOT_10.startsAt,
        blockedUntil: SLOT_10.blockedUntil,
        headCount: 18,
        status: 'confirmed',
        holdExpiresAt: null,
        exclusive: false,
      },
    ];
    const views = avail({ mode: 'shared', capacity: 20, bookings: full });
    const r = decideSlotAvailability(views, { mode: 'shared', headCount: 3 });
    expect(!r.ok && r.error.code).toBe('CAPACITY_EXCEEDED');
  });

  it('BR-BKG-02: a shared slot with enough seats for the request is ok', () => {
    const views = avail({ mode: 'shared', capacity: 20 });
    expect(decideSlotAvailability(views, { mode: 'shared', headCount: 20 }).ok).toBe(true);
  });

  it('BR-BKG-07: a slot in the past is OUTSIDE_BOOKING_WINDOW', () => {
    const r = decideSlotAvailability(avail({ now: new Date('2026-11-23T12:00:00Z') }), {
      mode: 'exclusive',
      headCount: 1,
    });
    expect(!r.ok && r.error.code).toBe('OUTSIDE_BOOKING_WINDOW');
  });

  it('BR-BKG-07: a slot inside the minimum notice is OUTSIDE_BOOKING_WINDOW', () => {
    const almost = new Date(SLOT_10.startsAt.getTime() - 30 * 60_000);
    const r = decideSlotAvailability(avail({ now: almost }), { mode: 'exclusive', headCount: 1 });
    expect(!r.ok && r.error.code).toBe('OUTSIDE_BOOKING_WINDOW');
  });

  it('AMN-03: a slot inside a blackout is SLOT_UNAVAILABLE', () => {
    const blackout = [
      { id: ids.id, startsAt: SLOT_10.startsAt, endsAt: SLOT_10.endsAt, reason: 'Repairs', closure: false },
    ];
    const r = decideSlotAvailability(avail({ blackouts: blackout }), { mode: 'exclusive', headCount: 1 });
    expect(!r.ok && r.error.code).toBe('SLOT_UNAVAILABLE');
  });

  it('AMN-01: a slot of a maintenance amenity is SLOT_UNAVAILABLE', () => {
    const r = decideSlotAvailability(avail({ status: 'under_maintenance' }), { mode: 'exclusive', headCount: 1 });
    expect(!r.ok && r.error.code).toBe('SLOT_UNAVAILABLE');
  });
});
