import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { slotGrid, type WeeklyWindow } from './index';
import { listDays } from './slots';

const KOLKATA = 'Asia/Kolkata';
// 2026-11-23 is a Monday in Asia/Kolkata.
const MON = parseLocalDate('2026-11-23');

const monday: WeeklyWindow[] = [
  { weekday: 1, openMinute: 6 * 60, closeMinute: 9 * 60 },
  { weekday: 1, openMinute: 17 * 60, closeMinute: 19 * 60 },
];

describe('AMN-03 slot grid from the weekly schedule', () => {
  it('AMN-03: slots of the slot length start at each window opening, in the property timezone', () => {
    const grid = slotGrid([MON], monday, 60, 0, KOLKATA);
    expect(grid.map((s) => s.startsAt.toISOString())).toEqual([
      '2026-11-23T00:30:00.000Z', // 06:00 IST
      '2026-11-23T01:30:00.000Z',
      '2026-11-23T02:30:00.000Z',
      '2026-11-23T11:30:00.000Z', // 17:00 IST
      '2026-11-23T12:30:00.000Z',
    ]);
  });

  it('AMN-03: the buffer separates slots: the next slot starts after slot length plus buffer', () => {
    const grid = slotGrid([MON], [{ weekday: 1, openMinute: 6 * 60, closeMinute: 9 * 60 }], 60, 30, KOLKATA);
    expect(grid.map((s) => s.startsAt.toISOString())).toEqual([
      '2026-11-23T00:30:00.000Z',
      '2026-11-23T02:00:00.000Z',
    ]);
    const first = grid[0]!;
    expect(first.endsAt.toISOString()).toBe('2026-11-23T01:30:00.000Z');
    expect(first.blockedUntil.toISOString()).toBe('2026-11-23T02:00:00.000Z');
    expect(grid[1]!.startsAt.getTime()).toBe(first.blockedUntil.getTime());
  });

  it('AMN-03: a partial slot at the closing time is not offered', () => {
    const grid = slotGrid([MON], [{ weekday: 1, openMinute: 6 * 60, closeMinute: 7 * 60 + 30 }], 60, 0, KOLKATA);
    expect(grid).toHaveLength(1);
  });

  it('AMN-03: days without a window produce no slots', () => {
    const tue = parseLocalDate('2026-11-24');
    expect(slotGrid([tue], monday, 60, 0, KOLKATA)).toEqual([]);
  });

  it('AMN-03: the grid is the same for an all-day window in a zone with DST (New York, March 2026)', () => {
    const sun = parseLocalDate('2026-03-08');
    const grid = slotGrid(
      [sun],
      [{ weekday: 7, openMinute: 0, closeMinute: 180 }],
      60,
      0,
      'America/New_York',
    );
    // 00:00 EST, 01:00 EST, then the 02:00-02:59 hour does not exist, so the slot at 03:00 EDT follows at 07:00Z.
    expect(grid.map((s) => s.startsAt.toISOString())).toEqual([
      '2026-03-08T05:00:00.000Z',
      '2026-03-08T06:00:00.000Z',
      '2026-03-08T07:00:00.000Z',
    ]);
  });

  it('BR-BKG-07: listDays returns the inclusive calendar dates of a range', () => {
    expect(listDays(parseLocalDate('2026-12-30'), parseLocalDate('2027-01-01')).map(String)).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
    ]);
    expect(listDays(parseLocalDate('2026-12-02'), parseLocalDate('2026-12-01'))).toEqual([]);
  });
});
