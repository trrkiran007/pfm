import { describe, expect, it } from 'vitest';
import { createBookingNoticeDisplayQueries } from './notice-display-query';
import type { BookingsTx, BookingsUnitOfWork } from './ports';

/**
 * I7 slice 3 (COM-01, COM-05 merge fields; ADR-0018): Bookings' published read of what a notice shows about a booking: the
 * amenity's name, the slot and the unit. Another property's booking and unknown ids are absent. Synthetic values.
 */
const T = '0195f3a0-0000-7000-8000-0000000000aa';
const P = '0195f3a0-0000-7000-8000-0000000000bb';
const B1 = '0195f3a0-0000-7000-8000-0000000000e1';
const B2 = '0195f3a0-0000-7000-8000-0000000000e2';
const AM = '0195f3a0-0000-7000-8000-0000000000e3';
const UNIT = '0195f3a0-0000-7000-8000-0000000000e7';

describe('COM-01 booking notice display facts (bookings published query)', () => {
  it('COM-01: the amenity name, start, end and unit of each booking of the property; others are absent', async () => {
    const scopes: unknown[] = [];
    const tx = {
      bookings: {
        get: async (id: string) =>
          id === B1
            ? {
                id: B1,
                propertyId: P,
                amenityId: AM,
                unitId: UNIT,
                startsAt: new Date('2026-12-20T12:30:00.000Z'),
                endsAt: new Date('2026-12-20T14:30:00.000Z'),
              }
            : id === B2
              ? {
                  id: B2,
                  propertyId: '0195f3a0-0000-7000-8000-0000000000ff',
                  amenityId: AM,
                  unitId: null,
                  startsAt: new Date(0),
                  endsAt: new Date(0),
                }
              : null,
      },
      amenities: { get: async (id: string) => (id === AM ? { id: AM, name: 'Clubhouse Hall' } : null) },
    } as unknown as BookingsTx;
    const uow = {
      run: async <X>(scope: unknown, fn: (t: BookingsTx) => Promise<X>) => {
        scopes.push(scope);
        return fn(tx);
      },
    } as unknown as BookingsUnitOfWork;
    const q = createBookingNoticeDisplayQueries(uow);
    expect(await q.bookings(T, P, [B1, B2, B1])).toEqual([
      {
        id: B1,
        amenityName: 'Clubhouse Hall',
        startsAt: '2026-12-20T12:30:00.000Z',
        endsAt: '2026-12-20T14:30:00.000Z',
        unitId: UNIT,
      },
    ]);
    expect(scopes).toEqual([{ tenantId: T, propertyId: P, userId: null }]);
    expect(await q.bookings(T, P, [])).toEqual([]);
  });
});
