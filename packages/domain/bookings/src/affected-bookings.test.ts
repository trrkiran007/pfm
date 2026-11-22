import { describe, expect, it } from 'vitest';
import { bookingsAffectedByBlackout, isAffectedByBlackout, type AffectedCandidate } from './affected-bookings';
import type { Blackout } from './schedule';

const at = (iso: string) => new Date(iso);
const NOW = at('2026-12-01T00:00:00Z');

const blackout: Blackout = {
  id: '00000000-0000-7000-8000-000000000001',
  startsAt: at('2026-12-10T11:00:00Z'),
  endsAt: at('2026-12-10T12:00:00Z'),
  reason: 'Pool cleaning',
  closure: false,
};

const booking = (overrides: Partial<AffectedCandidate> = {}): AffectedCandidate => ({
  id: '00000000-0000-7000-8000-0000000000aa',
  startsAt: at('2026-12-10T10:00:00Z'),
  endsAt: at('2026-12-10T11:30:00Z'),
  status: 'confirmed',
  holdExpiresAt: null,
  ...overrides,
});

describe('OQ-53 bookings affected by a blackout', () => {
  it('OQ-53: a confirmed booking that overlaps the blackout period is affected', () => {
    expect(isAffectedByBlackout(booking(), blackout, NOW)).toBe(true);
  });

  it('OQ-53: a booking that fully contains the blackout is affected', () => {
    const wide = booking({ startsAt: at('2026-12-10T09:00:00Z'), endsAt: at('2026-12-10T13:00:00Z') });
    expect(isAffectedByBlackout(wide, blackout, NOW)).toBe(true);
  });

  it('OQ-53: a booking that ends exactly when the blackout starts is not affected (half-open)', () => {
    const before = booking({ startsAt: at('2026-12-10T10:00:00Z'), endsAt: at('2026-12-10T11:00:00Z') });
    expect(isAffectedByBlackout(before, blackout, NOW)).toBe(false);
  });

  it('OQ-53: a booking that starts exactly when the blackout ends is not affected (half-open)', () => {
    const after = booking({ startsAt: at('2026-12-10T12:00:00Z'), endsAt: at('2026-12-10T13:00:00Z') });
    expect(isAffectedByBlackout(after, blackout, NOW)).toBe(false);
  });

  it('OQ-53: one minute of overlap at either edge is enough', () => {
    const tailIn = booking({ startsAt: at('2026-12-10T09:00:00Z'), endsAt: at('2026-12-10T11:01:00Z') });
    const headIn = booking({ startsAt: at('2026-12-10T11:59:00Z'), endsAt: at('2026-12-10T13:00:00Z') });
    expect(isAffectedByBlackout(tailIn, blackout, NOW)).toBe(true);
    expect(isAffectedByBlackout(headIn, blackout, NOW)).toBe(true);
  });

  it('OQ-53: buffers are excluded, so a buffer reaching into the blackout does not affect the booking', () => {
    // The booking itself ends at 11:00; its blocked range would run to 11:15 with a 15 minute buffer.
    const withBuffer = booking({ startsAt: at('2026-12-10T10:00:00Z'), endsAt: at('2026-12-10T11:00:00Z') });
    expect(isAffectedByBlackout(withBuffer, blackout, NOW)).toBe(false);
  });

  it('OQ-53: held bookings whose hold has not lapsed are affected', () => {
    const held = booking({ status: 'held', holdExpiresAt: at('2026-12-01T00:10:00Z') });
    expect(isAffectedByBlackout(held, blackout, NOW)).toBe(true);
  });

  it('OQ-53: held bookings whose hold has lapsed are not affected', () => {
    const lapsed = booking({ status: 'held', holdExpiresAt: at('2026-11-30T23:50:00Z') });
    expect(isAffectedByBlackout(lapsed, blackout, NOW)).toBe(false);
  });

  it('OQ-53: pending approval and checked-in bookings are affected', () => {
    expect(isAffectedByBlackout(booking({ status: 'pending_approval' }), blackout, NOW)).toBe(true);
    expect(isAffectedByBlackout(booking({ status: 'checked_in' }), blackout, NOW)).toBe(true);
  });

  it('OQ-53: bookings that do not block their slot are not affected', () => {
    for (const status of ['completed', 'no_show', 'cancelled', 'rejected', 'expired'] as const) {
      expect(isAffectedByBlackout(booking({ status }), blackout, NOW)).toBe(false);
    }
  });

  it('OQ-53: bookingsAffectedByBlackout keeps only the affected bookings and changes none of them', () => {
    const a = booking({ id: '00000000-0000-7000-8000-0000000000a1' });
    const b = booking({
      id: '00000000-0000-7000-8000-0000000000a2',
      startsAt: at('2026-12-11T10:00:00Z'),
      endsAt: at('2026-12-11T11:00:00Z'),
    });
    const c = booking({ id: '00000000-0000-7000-8000-0000000000a3', status: 'cancelled' });
    const out = bookingsAffectedByBlackout([a, b, c], blackout, NOW);
    expect(out.map((x) => x.id)).toEqual([a.id]);
    expect(out[0]).toBe(a);
  });
});
