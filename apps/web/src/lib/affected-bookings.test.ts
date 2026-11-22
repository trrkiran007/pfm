import { describe, expect, it } from 'vitest';
import { affectedBookingRow, mergeAffectedPages, type AffectedBooking } from './affected-bookings';

const TZ = 'Asia/Kolkata';
const AMENITY = '0195f3a0-0000-7000-8000-0000000000a2';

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
  it('OQ-53: a further page is appended in order, and a booking already shown is not repeated', () => {
    const first = [
      booking({ id: '0195f3a0-0000-7000-8000-0000000000d1' }),
      booking({ id: '0195f3a0-0000-7000-8000-0000000000d2' }),
    ];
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

describe('OQ-53 verification: property-local rows at the edges of the day and merged pages at the edges of the list', () => {
  it('OQ-53: local midnight reads 00:00, not 24:00, and a range that crosses midnight keeps the start day', () => {
    const row = affectedBookingRow(booking({ startsAt: '2026-12-09T18:30:00Z', endsAt: '2026-12-09T19:30:00Z' }), TZ);
    expect(row.day).toBe('2026-12-10');
    expect(row.time).toBe('00:00–01:00');
    const across = affectedBookingRow(
      booking({ startsAt: '2026-12-10T18:00:00Z', endsAt: '2026-12-10T19:00:00Z' }),
      TZ,
    );
    expect(across.day).toBe('2026-12-10');
    expect(across.time).toBe('23:30–00:30');
  });

  it('OQ-53: a zone other than India with daylight saving is honoured (New York, the day the clocks change)', () => {
    const NY = 'America/New_York';
    const before = affectedBookingRow(
      booking({ startsAt: '2026-03-08T06:30:00Z', endsAt: '2026-03-08T07:30:00Z' }),
      NY,
    );
    expect([before.day, before.time]).toEqual(['2026-03-08', '01:30–03:30']);
    const winter = affectedBookingRow(
      booking({ startsAt: '2026-12-10T15:00:00Z', endsAt: '2026-12-10T16:00:00Z' }),
      NY,
    );
    expect([winter.day, winter.time]).toEqual(['2026-12-10', '10:00–11:00']);
  });

  it('OQ-53: the first page merged into nothing is itself, and an empty next page changes nothing', () => {
    const one = [booking()];
    expect(mergeAffectedPages([], one)).toEqual(one);
    expect(mergeAffectedPages(one, [])).toEqual(one);
    expect(mergeAffectedPages([], [])).toEqual([]);
  });

  it('OQ-53: a repeat inside the next page is shown once, and neither input list is changed', () => {
    const d1 = booking({ id: '0195f3a0-0000-7000-8000-0000000000e1' });
    const d2 = booking({ id: '0195f3a0-0000-7000-8000-0000000000e2' });
    const shown = [d1];
    const next = [d2, d2];
    const merged = mergeAffectedPages(shown, next);
    expect(merged.map((b) => b.id)).toEqual([d1.id, d2.id]);
    expect(shown).toEqual([d1]);
    expect(next).toEqual([d2, d2]);
    expect(merged).not.toBe(shown);
  });

  it('OQ-53: a repeated booking keeps its first copy (the status it was shown with)', () => {
    const id = '0195f3a0-0000-7000-8000-0000000000e3';
    const merged = mergeAffectedPages([booking({ id, status: 'confirmed' })], [booking({ id, status: 'checked_in' })]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.status).toBe('confirmed');
  });
});
