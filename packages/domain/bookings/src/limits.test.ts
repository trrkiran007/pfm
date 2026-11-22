import { describe, expect, it } from 'vitest';
import { checkBookingLimits, weeklyMinutes, type LimitUsage } from './limits';
import type { BookingLimits } from './amenity';

const IST = 'Asia/Kolkata';
const NO_CAPS: BookingLimits = {
  advanceWindowDays: 30,
  minNoticeMinutes: 60,
  maxActivePerUnit: null,
  maxActivePerMember: null,
  maxHoursPerWeek: null,
};
const NONE: LimitUsage = { unitActive: 0, memberActive: 0, memberMinutesByWeek: new Map() };
const hour = (iso: string, h = 1) => ({
  startsAt: new Date(iso),
  endsAt: new Date(new Date(iso).getTime() + h * 3_600_000),
});

// Monday 2026-11-23 IST starts at 2026-11-22T18:30Z; the week of 2026-11-23 ends at 2026-11-29T18:30Z (Sunday midnight IST).
const MON_10_IST = '2026-11-23T04:30:00Z';

describe('BR-BKG-04 limits: active bookings per unit and per member', () => {
  it('BR-BKG-04: no caps means any number of active bookings is allowed', () => {
    const many: LimitUsage = { unitActive: 50, memberActive: 50, memberMinutesByWeek: new Map() };
    expect(
      checkBookingLimits({ limits: NO_CAPS, zone: IST, unitId: 'u1', requested: [hour(MON_10_IST)], usage: many }).ok,
    ).toBe(true);
  });

  it('BR-BKG-04: a unit at its maximum refuses one more booking with BOOKING_LIMIT_REACHED', () => {
    const limits = { ...NO_CAPS, maxActivePerUnit: 2 };
    const full: LimitUsage = { ...NONE, unitActive: 2 };
    const r = checkBookingLimits({ limits, zone: IST, unitId: 'u1', requested: [hour(MON_10_IST)], usage: full });
    expect(!r.ok && r.error.code).toBe('BOOKING_LIMIT_REACHED');
  });

  it('BR-BKG-04: a unit one below its maximum may book', () => {
    const limits = { ...NO_CAPS, maxActivePerUnit: 2 };
    const one: LimitUsage = { ...NONE, unitActive: 1 };
    expect(checkBookingLimits({ limits, zone: IST, unitId: 'u1', requested: [hour(MON_10_IST)], usage: one }).ok).toBe(
      true,
    );
  });

  it('BR-BKG-04: a member at the per-member maximum is refused with BOOKING_LIMIT_REACHED', () => {
    const limits = { ...NO_CAPS, maxActivePerMember: 3 };
    const full: LimitUsage = { ...NONE, memberActive: 3 };
    const r = checkBookingLimits({ limits, zone: IST, unitId: null, requested: [hour(MON_10_IST)], usage: full });
    expect(!r.ok && r.error.code).toBe('BOOKING_LIMIT_REACHED');
  });

  it('BR-BKG-04: a unit cap does not apply to a booking without a unit (member-only property)', () => {
    const limits = { ...NO_CAPS, maxActivePerUnit: 1 };
    const usage: LimitUsage = { ...NONE, unitActive: 9 };
    expect(checkBookingLimits({ limits, zone: IST, unitId: null, requested: [hour(MON_10_IST)], usage }).ok).toBe(true);
  });
});

describe('BKG-05 / BR-BKG-07 weekly hours in the property timezone (Monday to Sunday)', () => {
  it('BR-BKG-07: an interval is split at the local Monday midnight of the property timezone', () => {
    // 23:00 IST Sunday 2026-11-29 to 01:00 IST Monday 2026-11-30: one hour in each local week.
    const split = weeklyMinutes(
      [{ startsAt: new Date('2026-11-29T17:30:00Z'), endsAt: new Date('2026-11-29T19:30:00Z') }],
      IST,
    );
    expect([...split.entries()]).toEqual([
      ['2026-11-23', 60],
      ['2026-11-30', 60],
    ]);
  });

  it('BR-BKG-07: an interval inside one local day counts to its week only', () => {
    const one = weeklyMinutes([hour(MON_10_IST, 2)], IST);
    expect([...one.entries()]).toEqual([['2026-11-23', 120]]);
  });

  it('BKG-05: a week at its hour cap refuses more time with BOOKING_LIMIT_REACHED', () => {
    const limits = { ...NO_CAPS, maxHoursPerWeek: 2 };
    const usage: LimitUsage = { ...NONE, memberMinutesByWeek: new Map([['2026-11-23', 60]]) };
    const r = checkBookingLimits({ limits, zone: IST, unitId: null, requested: [hour(MON_10_IST, 2)], usage });
    expect(!r.ok && r.error.code).toBe('BOOKING_LIMIT_REACHED');
  });

  it('BKG-05: landing exactly on the cap is allowed', () => {
    const limits = { ...NO_CAPS, maxHoursPerWeek: 3 };
    const usage: LimitUsage = { ...NONE, memberMinutesByWeek: new Map([['2026-11-23', 60]]) };
    expect(checkBookingLimits({ limits, zone: IST, unitId: null, requested: [hour(MON_10_IST, 2)], usage }).ok).toBe(
      true,
    );
  });

  it('BKG-05: hours in another week do not count towards this week', () => {
    const limits = { ...NO_CAPS, maxHoursPerWeek: 2 };
    const usage: LimitUsage = { ...NONE, memberMinutesByWeek: new Map([['2026-11-16', 600]]) };
    expect(checkBookingLimits({ limits, zone: IST, unitId: null, requested: [hour(MON_10_IST, 2)], usage }).ok).toBe(
      true,
    );
  });
});
