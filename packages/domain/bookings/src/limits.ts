import {
  addDays,
  domainError,
  err,
  localDateInZone,
  ok,
  type DomainError,
  type Result,
} from '@propsquare/shared-kernel';
import type { BookingLimits } from './amenity';
import { BookingErrorCodes } from './errors';
import { isoWeekday, zonedInstant } from './time';

/** What the limit rules need from the database: active bookings of the unit and of the member (BR-BKG-04). */
export interface LimitUsage {
  /** Active (held, pending approval or confirmed, not yet ended) bookings on the unit. */
  readonly unitActive: number;
  /** Active bookings of the member. */
  readonly memberActive: number;
  /** Minutes of the member's active bookings per property-local week (key: the Monday, YYYY-MM-DD). */
  readonly memberMinutesByWeek: ReadonlyMap<string, number>;
}

export interface Interval {
  readonly startsAt: Date;
  readonly endsAt: Date;
}

/**
 * Minutes per property-local week (Monday to Sunday, BR-BKG-07). An interval that crosses local midnight of a
 * Monday is split, so a Sunday-night booking counts partly to the week that ends and partly to the next one.
 */
export function weeklyMinutes(intervals: readonly Interval[], zone: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const iv of intervals) {
    let s = iv.startsAt.getTime();
    const e = iv.endsAt.getTime();
    while (s < e) {
      const day = localDateInZone(new Date(s), zone);
      const monday = addDays(day, 1 - isoWeekday(day));
      const nextMonday = zonedInstant(addDays(monday, 7), 0, zone).getTime();
      const segmentEnd = Math.min(e, nextMonday);
      if (segmentEnd <= s) break;
      out.set(monday, (out.get(monday) ?? 0) + Math.round((segmentEnd - s) / 60_000));
      s = segmentEnd;
    }
  }
  return out;
}

/**
 * AMN-06 / BR-BKG-04: the caps of the amenity against what the unit and member already hold. Caps that are null
 * do not apply. The unit cap is skipped for a booking without a unit (property without units). Returns
 * BOOKING_LIMIT_REACHED (422) when any cap would be exceeded.
 */
export function checkBookingLimits(input: {
  readonly limits: BookingLimits;
  readonly zone: string;
  readonly unitId: string | null;
  readonly requested: readonly Interval[];
  readonly usage: LimitUsage;
}): Result<true, DomainError> {
  const { limits, usage } = input;
  const reached = (what: string) =>
    err(
      domainError(BookingErrorCodes.BOOKING_LIMIT_REACHED, `This booking would exceed the ${what} limit`, [
        { limit: what },
      ]),
    );

  if (input.unitId !== null && limits.maxActivePerUnit !== null && usage.unitActive + 1 > limits.maxActivePerUnit) {
    return reached('active bookings per unit');
  }
  if (limits.maxActivePerMember !== null && usage.memberActive + 1 > limits.maxActivePerMember) {
    return reached('active bookings per member');
  }
  if (limits.maxHoursPerWeek !== null) {
    const capMinutes = limits.maxHoursPerWeek * 60;
    for (const [week, minutes] of weeklyMinutes(input.requested, input.zone)) {
      const total = (usage.memberMinutesByWeek.get(week) ?? 0) + minutes;
      if (total > capMinutes) return reached('hours per week');
    }
  }
  return ok(true as const);
}
