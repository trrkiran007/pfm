import { describe, expect, it } from 'vitest';
import {
  affectedBookingRow,
  affectedBookingsPath,
  mergeAffectedPages,
  type AffectedBooking,
} from './affected-bookings';

const TZ = 'Asia/Kolkata';
const PROPERTY = '0195f3a0-0000-7000-8000-000000000001';
const AMENITY = '0195f3a0-0000-7000-8000-0000000000a2';
const BLACKOUT = '0195f3a0-0000-7000-8000-0000000000b3';

const booking = (over: Partial<AffectedBooking> = {}): AffectedBooking => ({
  id: '0195f3a0-0000-7000-8000-0000000000c4',
  amenityId: AMENITY,
  startsAt: '2026-12-10T04:30:00Z',
  endsAt: '2026-12-10T05:30:00Z',
  status: 'confirmed',
  ...over,
});

describe('OQ-53 staff list of bookings a blackout affects (rows)', () => {
  it('OQ-53: a row shows the property-local day and time range (04:30Z is 10:00 in Asia/Kolkata)', () => {
    const row = affectedBookingRow(booking(), TZ);
    expect(row.day).toBe('2026-12-10');
    expect(row.time).toBe('10:00–11:00');
  });

  it('OQ-53: the local day is taken in the property zone, not UTC (20:00Z on the 9th is the 10th in India)', () => {
    const row = affectedBookingRow(booking({ startsAt: '2026-12-09T20:00:00Z', endsAt: '2026-12-09T21:00:00Z' }), TZ);
    expect(row.day).toBe('2026-12-10');
    expect(row.time).toBe('01:30–02:30');
  });

  it('OQ-53: the status is carried through for the status badge, and the link uses the booking UUID', () => {
    const row = affectedBookingRow(booking({ status: 'checked_in' }), TZ);
    expect(row.status).toBe('checked_in');
    expect(row.href).toBe(`/app/bookings/${booking().id}`);
  });
});

describe('OQ-53 staff list of bookings a blackout affects (request and paging)', () => {
  it('OQ-53: the path names the blackout and carries the page size; the cursor is URL-encoded', () => {
    expect(affectedBookingsPath(PROPERTY, AMENITY, BLACKOUT)).toBe(
      `/api/v1/properties/${PROPERTY}/amenities/${AMENITY}/blackouts/${BLACKOUT}/affected-bookings?limit=50`,
    );
    expect(affectedBookingsPath(PROPERTY, AMENITY, BLACKOUT, 'a b+c')).toContain('&cursor=a%20b%2Bc');
  });

  it('OQ-53: a further page is appended in order, and a booking already shown is not repeated', () => {
    const first = [booking({ id: '0195f3a0-0000-7000-8000-0000000000d1' }), booking({ id: '0195f3a0-0000-7000-8000-0000000000d2' })];
    const merged = mergeAffectedPages(first, [
      booking({ id: '0195f3a0-0000-7000-8000-0000000000d2' }),
      booking({ id: '0195f3a0-0000-7000-8000-0000000000d3' }),
    ]);
    expect(merged.map((b) => b.id)).toEqual([
      '0195f3a0-0000-7000-8000-0000000000d1',
      '0195f3a0-0000-7000-8000-0000000000d2',
      '0195f3a0-0000-7000-8000-0000000000d3',
    ]);
  });
});
