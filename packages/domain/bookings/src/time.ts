import type { LocalDate } from '@propsquare/shared-kernel';

/** ISO weekday: Monday = 1 … Sunday = 7 (CLAUDE.md section 3 uses the same convention for schedules). */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(zone, f);
  }
  return f;
}

/** UTC offset of `zone` at `instantMs`, in milliseconds (wall clock minus UTC). Pure: no I/O. */
function offsetMs(instantMs: number, zone: string): number {
  const ms = Math.floor(instantMs / 1000) * 1000;
  const parts = formatterFor(zone).formatToParts(new Date(ms));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wallAsUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return wallAsUtc - ms;
}

/** ISO weekday of a calendar date (no zone involved: the date is already local). */
export function isoWeekday(date: LocalDate): Weekday {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return (dow === 0 ? 7 : dow) as Weekday;
}

/**
 * The instant at which the property's wall clock shows `date` at `minuteOfDay` (0 to 1440, where 1440 is
 * the next midnight). BR-BKG-07: booking times are property-local. DST: an ambiguous local time (clocks
 * go back) resolves to the earlier instant; a skipped local time (clocks go forward) resolves to the
 * instant after the jump, so the grid never places a slot inside a missing hour.
 */
export function zonedInstant(date: LocalDate, minuteOfDay: number, zone: string): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const localMs = Date.UTC(y, m - 1, d) + minuteOfDay * MINUTE_MS;
  const offBefore = offsetMs(localMs - DAY_MS, zone);
  const offAfter = offsetMs(localMs + DAY_MS, zone);
  const valid = [offBefore, offAfter]
    .map((off) => localMs - off)
    .filter((candidate) => offsetMs(candidate, zone) === localMs - candidate);
  if (valid.length > 0) return new Date(Math.min(...valid));
  return new Date(localMs - offBefore);
}

/** Minute of the property-local day (0 to 1439) of an instant. */
export function localMinuteOf(instant: Date, zone: string): number {
  const wall = new Date(instant.getTime() + offsetMs(instant.getTime(), zone));
  return wall.getUTCHours() * 60 + wall.getUTCMinutes();
}

/** "HH:MM" to minutes of the day; "24:00" is 1440. Anything else is null. */
export function parseHhmm(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59 || (h === 24 && min !== 0)) return null;
  return h * 60 + min;
}

export function formatMinute(minute: number): string {
  if (minute === 1440) return '24:00';
  const h = Math.floor(minute / 60);
  const min = minute % 60;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}
