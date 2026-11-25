import { daysBetween, divideHalfUp, type LocalDate } from '@propsquare/shared-kernel';

/**
 * BR-BIL-07 pro-rata (pure; the flagged behaviour is BIL-14, slice 9). Pro-rata amount = cycle amount x occupied days /
 * days in cycle, rounded half-up to the paisa. OQ-75: the rule covers move-ins only, so occupancy counts from the move-in
 * day to the end of the period. Money is bigint paise; no floating point.
 */
export interface Period {
  readonly start: LocalDate;
  readonly end: LocalDate;
}

export const daysInPeriod = (period: Period): number => daysBetween(period.start, period.end) + 1;

/** OQ-75: days of the period a move-in occupies. Before or on the first day: the whole period. After it: none. */
export function occupiedDaysInPeriod(moveIn: LocalDate, period: Period): number {
  if (moveIn <= period.start) return daysInPeriod(period);
  if (moveIn > period.end) return 0;
  return daysBetween(moveIn, period.end) + 1;
}

export function proRataMinor(cycleAmountMinor: bigint, occupiedDays: number, daysInCycle: number): bigint {
  if (typeof cycleAmountMinor !== 'bigint' || cycleAmountMinor < 0n)
    throw new RangeError('the cycle amount is a non-negative bigint of paise (BR-MNY-01)');
  if (!Number.isInteger(daysInCycle) || daysInCycle <= 0) throw new RangeError('the cycle must have days');
  if (!Number.isInteger(occupiedDays) || occupiedDays < 0 || occupiedDays > daysInCycle)
    throw new RangeError('occupied days are a whole number from 0 to the days in the cycle');
  return divideHalfUp(cycleAmountMinor * BigInt(occupiedDays), BigInt(daysInCycle));
}

/** BIL-14 / OQ-75: an occupancy of a subject, as residency publishes it (end null while open). */
export interface OccupancySpan {
  readonly unitId: string;
  readonly memberId: string;
  readonly isPrimary: boolean;
  readonly startDate: LocalDate;
  readonly endDate: LocalDate | null;
}

/** Half-open cover: the occupancy is in force on the day (start on or before it, end after it or open). */
const coversDay = (s: OccupancySpan, day: LocalDate): boolean =>
  s.startDate <= day && (s.endDate === null || day < s.endDate);

/**
 * BIL-14 / OQ-75 (pure): the pro-rata start of a member, or undefined when it is not pro-rated. A genuine move-in only: no
 * occupancy of the member (on any flat) covers the period start; the start is the earliest of its occupancies starting inside
 * the period and not after the run day (a future-dated start is not a move-in yet).
 */
export function memberMoveInOf(
  spans: readonly OccupancySpan[],
  memberId: string,
  period: Period,
  runDay: LocalDate,
): LocalDate | undefined {
  const mine = spans.filter((s) => s.memberId === memberId);
  if (mine.some((s) => coversDay(s, period.start))) return undefined;
  return earliestStartIn(mine, period, runDay);
}

/**
 * BIL-14 / OQ-75 (pure): the pro-rata start of a unit (skip vacant on), or undefined. Pro-rated only when the unit was vacant
 * at the period start (no primary occupancy covers it) and its primary occupancy starts inside the period, not after the run day.
 */
export function unitMoveInOf(
  spans: readonly OccupancySpan[],
  unitId: string,
  period: Period,
  runDay: LocalDate,
): LocalDate | undefined {
  const primary = spans.filter((s) => s.unitId === unitId && s.isPrimary);
  if (primary.some((s) => coversDay(s, period.start))) return undefined;
  return earliestStartIn(primary, period, runDay);
}

function earliestStartIn(spans: readonly OccupancySpan[], period: Period, runDay: LocalDate): LocalDate | undefined {
  const last = period.end < runDay ? period.end : runDay;
  let found: LocalDate | undefined;
  for (const s of spans) {
    if (s.startDate <= period.start || s.startDate > last) continue;
    if (found === undefined || s.startDate < found) found = s.startDate;
  }
  return found;
}
