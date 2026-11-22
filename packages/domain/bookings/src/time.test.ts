import { parseLocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { formatMinute, isoWeekday, localMinuteOf, parseHhmm, zonedInstant } from './time';

describe('BR-BKG-07 booking times are in the property timezone', () => {
  it('BR-BKG-07: 10:00 in Asia/Kolkata is 04:30 UTC (IST has no DST)', () => {
    expect(zonedInstant(parseLocalDate('2026-12-01'), 10 * 60, 'Asia/Kolkata').toISOString()).toBe(
      '2026-12-01T04:30:00.000Z',
    );
  });

  it('BR-BKG-07: the same wall clock differs by zone (Asia/Kolkata vs America/New_York in winter)', () => {
    const day = parseLocalDate('2026-12-01');
    const kolkata = zonedInstant(day, 9 * 60, 'Asia/Kolkata');
    const newYork = zonedInstant(day, 9 * 60, 'America/New_York');
    expect(newYork.getTime() - kolkata.getTime()).toBe((5 * 60 + 30 - -5 * 60) * 60_000);
  });

  it('BR-BKG-07: DST gap (2026-03-08 02:30 does not exist in New York) resolves to the instant after the jump', () => {
    const instant = zonedInstant(parseLocalDate('2026-03-08'), 2 * 60 + 30, 'America/New_York');
    expect(instant.toISOString()).toBe('2026-03-08T07:30:00.000Z');
  });

  it('BR-BKG-07: DST overlap (2026-11-01 01:30 happens twice in New York) resolves to the earlier instant', () => {
    const instant = zonedInstant(parseLocalDate('2026-11-01'), 90, 'America/New_York');
    expect(instant.toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });

  it('BR-BKG-07: local minute of an instant is read in the property zone', () => {
    expect(localMinuteOf(new Date('2026-12-01T04:30:00Z'), 'Asia/Kolkata')).toBe(10 * 60);
    expect(localMinuteOf(new Date('2026-12-01T04:30:00Z'), 'America/New_York')).toBe(23 * 60 + 30);
  });

  it('AMN-03: ISO weekdays run Monday=1 to Sunday=7', () => {
    expect(isoWeekday(parseLocalDate('2026-11-23'))).toBe(1); // Monday
    expect(isoWeekday(parseLocalDate('2026-11-22'))).toBe(7); // Sunday
  });

  it('AMN-03: "HH:MM" parses to minutes, with 24:00 as the end of the day; malformed text is rejected', () => {
    expect(parseHhmm('06:30')).toBe(390);
    expect(parseHhmm('24:00')).toBe(1440);
    expect(parseHhmm('24:01')).toBeNull();
    expect(parseHhmm('6:30')).toBeNull();
    expect(parseHhmm('12:60')).toBeNull();
    expect(formatMinute(390)).toBe('06:30');
    expect(formatMinute(1440)).toBe('24:00');
  });
});
