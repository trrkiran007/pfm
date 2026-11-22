import { addDays, dayKey } from './format';

/** BKG-09: the seven local dates of the week that starts on `start` (`YYYY-MM-DD`). */
export function weekDays(start: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

/**
 * Items keyed by their start day in the property timezone (a calendar column), each column in start-time order.
 * Columns come out in day order.
 */
export function groupByLocalDay<T extends { readonly startsAt: string }>(
  items: readonly T[],
  timeZone: string,
): Map<string, T[]> {
  const sorted = [...items].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  const out = new Map<string, T[]>();
  for (const item of sorted) {
    const key = dayKey(item.startsAt, timeZone);
    out.set(key, [...(out.get(key) ?? []), item]);
  }
  return new Map([...out.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
