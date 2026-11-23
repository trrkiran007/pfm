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
