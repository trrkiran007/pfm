/**
 * Display of instants and local dates in the property's timezone (BR-MNY-06; booking times are property-local).
 * Pure Intl formatting; the server decides what is bookable.
 */
export function formatInstant(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-IN', { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
}

/** `HH:mm` of an instant in the zone. */
export function timeOfDay(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
    new Date(iso),
  );
}

/** `YYYY-MM-DD` of an instant in the zone. */
export function dayKey(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(iso),
  );
}

/** Today's local date in the zone, `YYYY-MM-DD`. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  return dayKey(now.toISOString(), timeZone);
}

/** Adds whole days to a `YYYY-MM-DD` calendar date. */
export function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A `YYYY-MM-DD` calendar date as a short day label, e.g. `Mon 7 Dec` (a date only: no timezone shift). */
export function formatDay(ymd: string): string {
  return new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(
    new Date(`${ymd}T00:00:00Z`),
  );
}

/** BR-BKG-07: a period in the property's timezone; the end repeats the date only when it falls on another local day. */
export function formatRange(startIso: string, endIso: string, timeZone: string): string {
  const day = (iso: string) =>
    new Intl.DateTimeFormat('en-IN', { timeZone, day: 'numeric', month: 'short', year: 'numeric' }).format(
      new Date(iso),
    );
  const start = `${day(startIso)}, ${timeOfDay(startIso, timeZone)}`;
  const end = timeOfDay(endIso, timeZone);
  return dayKey(startIso, timeZone) === dayKey(endIso, timeZone)
    ? `${start}–${end}`
    : `${start} – ${day(endIso)}, ${end}`;
}
