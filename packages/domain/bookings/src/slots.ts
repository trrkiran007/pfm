import { addDays, type LocalDate } from '@propsquare/shared-kernel';
import type { WeeklyWindow } from './schedule';
import { isoWeekday, zonedInstant, type Weekday } from './time';

/** One bookable start on the grid. The next grid start is `blockedUntil` (end plus buffer). */
export interface Slot {
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly blockedUntil: Date;
  readonly localDate: LocalDate;
  readonly weekday: Weekday;
  readonly minuteOfDay: number;
}

/** Calendar dates from `from` to `to`, both inclusive (empty when `to` is before `from`). */
export function listDays(from: LocalDate, to: LocalDate): LocalDate[] {
  const out: LocalDate[] = [];
  for (let d: LocalDate = from; d <= to; d = addDays(d, 1)) {
    out.push(d);
    if (out.length > 400) break;
  }
  return out;
}

/**
 * AMN-03 slot grid: every slot of the length that fits inside a window, in the property timezone. The
 * step is slot length plus buffer, so neighbouring slots' blocked ranges meet without overlapping.
 */
export function slotGrid(
  days: readonly LocalDate[],
  windows: readonly WeeklyWindow[],
  slotMinutes: number,
  bufferMinutes: number,
  zone: string,
): Slot[] {
  const out: Slot[] = [];
  for (const day of days) {
    const weekday = isoWeekday(day);
    const sameDay = windows.filter((w) => w.weekday === weekday).sort((a, b) => a.openMinute - b.openMinute);
    for (const w of sameDay) {
      for (let start = w.openMinute; start + slotMinutes <= w.closeMinute; start += slotMinutes + bufferMinutes) {
        const startsAt = zonedInstant(day, start, zone);
        const endsAt = new Date(startsAt.getTime() + slotMinutes * 60_000);
        const blockedUntil = new Date(endsAt.getTime() + bufferMinutes * 60_000);
        out.push({ startsAt, endsAt, blockedUntil, localDate: day, weekday, minuteOfDay: start });
      }
    }
  }
  return out;
}
