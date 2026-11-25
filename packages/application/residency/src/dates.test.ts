import { describe, expect, it } from 'vitest';
import { residencyToday } from './dates';

/**
 * I4 slice 7 fix 4 (D2, BR-MNY-06, CLAUDE.md section 6): residency's "today" is the property-local calendar date, not the
 * UTC day. The instants are fixed; the zone is the property's.
 */
describe('D2 residencyToday is the property-local date', () => {
  it('D2 / BR-MNY-06: at 00:30 IST (19:00 UTC the day before) the local date is the IST day, not the UTC day', () => {
    expect(residencyToday(new Date('2026-11-24T19:00:00Z'), 'Asia/Kolkata')).toBe('2026-11-25');
  });

  it('D2 / BR-MNY-06: a zone west of UTC gives the earlier local day (America/Los_Angeles at 07:30 UTC)', () => {
    expect(residencyToday(new Date('2026-11-25T07:30:00Z'), 'America/Los_Angeles')).toBe('2026-11-24');
  });
});
