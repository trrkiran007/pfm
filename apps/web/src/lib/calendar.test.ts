import { describe, expect, it } from 'vitest';
import { groupByLocalDay, weekDays } from './calendar';

describe('BKG-09 staff calendar grouping', () => {
  it('BKG-09: a week is seven consecutive local days from the start day', () => {
    expect(weekDays('2026-12-30')).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
      '2027-01-03',
      '2027-01-04',
      '2027-01-05',
    ]);
  });

  it('BKG-09: items group by their start day in the property timezone and sort by start time', () => {
    // 2026-12-07T20:30Z is 2026-12-08 02:00 in Asia/Kolkata, so it belongs to the 8th there.
    const items = [
      { id: 'late', startsAt: '2026-12-07T20:30:00Z' },
      { id: 'early', startsAt: '2026-12-07T04:30:00Z' },
      { id: 'mid', startsAt: '2026-12-07T09:00:00Z' },
    ];
    const grouped = groupByLocalDay(items, 'Asia/Kolkata');
    expect([...grouped.keys()]).toEqual(['2026-12-07', '2026-12-08']);
    expect(grouped.get('2026-12-07')!.map((x) => x.id)).toEqual(['early', 'mid']);
    expect(grouped.get('2026-12-08')!.map((x) => x.id)).toEqual(['late']);
  });
});
