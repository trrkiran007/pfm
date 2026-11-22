import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { computeAvailability, isBlockingBooking, type ActiveBooking } from './availability';
import { slotGrid, type Blackout } from './index';

const KOLKATA = 'Asia/Kolkata';
const DAY = parseLocalDate('2026-11-23'); // Monday, IST
const NOON_IST = new Date('2026-11-23T06:30:00Z'); // 12:00 IST on the same day
const GRID = slotGrid([DAY], [{ weekday: 1, openMinute: 9 * 60, closeMinute: 13 * 60 }], 60, 30, KOLKATA);
const LIMITS = { advanceWindowDays: 30, minNoticeMinutes: 60 };

const booking = (over: Partial<ActiveBooking> & Pick<ActiveBooking, 'startsAt' | 'blockedUntil'>): ActiveBooking => ({
  headCount: 1,
  status: 'confirmed',
  holdExpiresAt: null,
  exclusive: true,
  ...over,
});

function view(bookings: ActiveBooking[], over: Partial<Parameters<typeof computeAvailability>[0]> = {}) {
  return computeAvailability({
    slots: GRID,
    now: over.now ?? new Date('2026-11-20T00:00:00Z'),
    zone: KOLKATA,
    mode: 'exclusive',
    capacity: 1,
    status: 'active',
    limits: LIMITS,
    blackouts: [],
    bookings,
    ...over,
  });
}

describe('BKG-01 availability view and BR-BKG-01 exclusive slots', () => {
  it('BKG-01: every grid slot is listed with a state; an untouched day is free', () => {
    const out = view([]);
    expect(out).toHaveLength(GRID.length);
    expect(out.every((s) => s.state === 'free' && s.reason === null)).toBe(true);
  });

  it('BR-BKG-01: an exclusive slot is taken by a confirmed booking that overlaps its blocked range, buffer included', () => {
    // Booking 09:00-10:00 IST blocks until 10:30 with the 30 min buffer; the next grid slot starts at 10:30.
    const first = GRID[0]!;
    const taken = booking({ startsAt: first.startsAt, blockedUntil: first.blockedUntil });
    const out = view([taken]);
    expect(out[0]).toMatchObject({ state: 'taken' });
    expect(out[1]).toMatchObject({ state: 'free' });
  });

  it('BR-BKG-01: a booking that ends just before the next slot start (buffer) does not block a neighbour that starts after the buffer', () => {
    const second = GRID[1]!;
    const before = booking({ startsAt: GRID[0]!.startsAt, blockedUntil: GRID[0]!.blockedUntil });
    expect(view([before])[1]).toMatchObject({ state: 'free' });
    expect(second.startsAt.getTime()).toBe(GRID[0]!.blockedUntil.getTime());
  });

  it('BR-BKG-01: expired and cancelled bookings do not take a slot; a held booking past its hold does not either', () => {
    const first = GRID[0]!;
    const expiredHold = booking({
      startsAt: first.startsAt,
      blockedUntil: first.blockedUntil,
      status: 'held',
      holdExpiresAt: new Date('2026-11-20T00:05:00Z'),
    });
    const cancelled = booking({ startsAt: first.startsAt, blockedUntil: first.blockedUntil, status: 'cancelled' });
    const expired = booking({ startsAt: first.startsAt, blockedUntil: first.blockedUntil, status: 'expired' });
    expect(view([expiredHold], { now: new Date('2026-11-20T00:10:00Z') })[0]!.state).toBe('free');
    expect(view([cancelled])[0]!.state).toBe('free');
    expect(view([expired])[0]!.state).toBe('free');
  });

  it('BKG-04: a live hold (not yet expired) and a pending approval both take the slot', () => {
    const first = GRID[0]!;
    const liveHold = booking({
      startsAt: first.startsAt,
      blockedUntil: first.blockedUntil,
      status: 'held',
      holdExpiresAt: new Date('2026-11-20T00:20:00Z'),
    });
    const pending = booking({ startsAt: first.startsAt, blockedUntil: first.blockedUntil, status: 'pending_approval' });
    expect(view([liveHold], { now: new Date('2026-11-20T00:10:00Z') })[0]!.state).toBe('taken');
    expect(view([pending])[0]!.state).toBe('taken');
  });

  it('BR-BKG-01: isBlockingBooking follows the slot-blocking statuses (held, pending_approval, confirmed, checked_in; OQ-52) with live holds only', () => {
    const b = booking({ startsAt: GRID[0]!.startsAt, blockedUntil: GRID[0]!.blockedUntil });
    expect(isBlockingBooking({ ...b, status: 'confirmed' }, NOON_IST)).toBe(true);
    expect(isBlockingBooking({ ...b, status: 'pending_approval' }, NOON_IST)).toBe(true);
    expect(isBlockingBooking({ ...b, status: 'checked_in' }, NOON_IST)).toBe(true);
    expect(isBlockingBooking({ ...b, status: 'no_show' }, NOON_IST)).toBe(false);
    expect(isBlockingBooking({ ...b, status: 'rejected' }, NOON_IST)).toBe(false);
    expect(isBlockingBooking({ ...b, status: 'held', holdExpiresAt: new Date('2026-11-23T07:00:00Z') }, NOON_IST)).toBe(
      true,
    );
    expect(isBlockingBooking({ ...b, status: 'held', holdExpiresAt: new Date('2026-11-23T06:00:00Z') }, NOON_IST)).toBe(
      false,
    );
  });
});

describe('BKG-05 shared capacity (BR-BKG-02)', () => {
  it('BR-BKG-02: a shared slot reports the remaining capacity and is taken only when full', () => {
    const first = GRID[0]!;
    const shared = [
      booking({ startsAt: first.startsAt, blockedUntil: first.blockedUntil, headCount: 15, exclusive: false }),
    ];
    const out = view(shared, { mode: 'shared', capacity: 20 });
    expect(out[0]).toMatchObject({ state: 'free', remainingCapacity: 5 });
    const full = [
      booking({ startsAt: first.startsAt, blockedUntil: first.blockedUntil, headCount: 15, exclusive: false }),
      booking({ startsAt: first.startsAt, blockedUntil: first.blockedUntil, headCount: 5, exclusive: false }),
    ];
    expect(view(full, { mode: 'shared', capacity: 20 })[0]).toMatchObject({ state: 'taken', remainingCapacity: 0 });
  });

  it('BR-BKG-02: a shared slot with no bookings reports full capacity', () => {
    expect(view([], { mode: 'shared', capacity: 20 })[0]).toMatchObject({ state: 'free', remainingCapacity: 20 });
  });

  it('BR-BKG-02: an exclusive slot reports no remaining capacity figure', () => {
    expect(view([])[0]!.remainingCapacity).toBeNull();
  });
});

describe('AMN-03 / AMN-06 / BR-BKG-07 unavailable reasons', () => {
  it('BR-BKG-07: slots in the past and slots inside the minimum notice are unavailable', () => {
    const out = view([], { now: new Date('2026-11-23T04:20:00Z') }); // 09:50 IST
    expect(out[0]).toMatchObject({ state: 'unavailable', reason: 'past' });
    expect(out[1]).toMatchObject({ state: 'unavailable', reason: 'too_soon' }); // 10:30 IST is under 60 min away
    expect(out[2]).toMatchObject({ state: 'free' }); // 11:30 IST
  });

  it('AMN-06: slots beyond the advance window are unavailable', () => {
    const out = view([], {
      now: new Date('2026-10-01T00:00:00Z'),
      limits: { advanceWindowDays: 3, minNoticeMinutes: 0 },
    });
    expect(out[0]).toMatchObject({ state: 'unavailable', reason: 'outside_window' });
    const near = view([], {
      now: new Date('2026-11-21T00:00:00Z'),
      limits: { advanceWindowDays: 3, minNoticeMinutes: 0 },
    });
    expect(near[0]).toMatchObject({ state: 'free' });
  });

  it('AMN-03: a blackout blocks every slot that overlaps it', () => {
    const blackouts: Blackout[] = [
      {
        id: '0193a1c2-7b4e-7c1d-9f00-0000000000c1',
        startsAt: new Date('2026-11-23T04:00:00Z'), // 09:30 IST
        endsAt: new Date('2026-11-23T05:15:00Z'), // 10:45 IST
        reason: 'Repainting',
        closure: false,
      },
    ];
    const out = view([], { blackouts });
    expect(out[0]).toMatchObject({ state: 'unavailable', reason: 'blackout' });
    expect(out[1]).toMatchObject({ state: 'unavailable', reason: 'blackout' });
    expect(out[2]).toMatchObject({ state: 'free' });
  });

  it('AMN-01: an amenity under maintenance shows every slot as unavailable (maintenance); hidden amenities are not bookable', () => {
    expect(view([], { status: 'under_maintenance' }).every((s) => s.reason === 'maintenance')).toBe(true);
    expect(view([], { status: 'hidden' }).every((s) => s.state === 'unavailable')).toBe(true);
  });
});
