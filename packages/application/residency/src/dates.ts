import { localDateInZone } from '@propsquare/shared-kernel';

/**
 * Calendar date (YYYY-MM-DD) of an instant in the property's timezone: the "today" of occupancy checks (BR-MNY-06,
 * I4 slice 7 fix 4 D2). The zone comes from tenancy's published query; the UTC day is never the property's day.
 */
export const residencyToday = (now: Date, timeZone: string): string => localDateInZone(now, timeZone);

/**
 * Member ids grouped by the property-local date of their own property, so one occupancy read per distinct day answers a
 * multi-property list. A member whose property has no zone (unknown property) is left out.
 */
export function memberIdsByLocalDay(
  members: readonly { readonly id: string; readonly propertyId: string }[],
  zones: ReadonlyMap<string, string>,
  now: Date,
): Map<string, string[]> {
  const byDay = new Map<string, string[]>();
  for (const m of members) {
    const zone = zones.get(m.propertyId);
    if (!zone) continue;
    const day = residencyToday(now, zone);
    byDay.set(day, [...(byDay.get(day) ?? []), m.id]);
  }
  return byDay;
}
