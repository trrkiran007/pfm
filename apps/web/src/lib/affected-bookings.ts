import { dayKey, timeOfDay } from './format';

/** One booking of the OQ-53 list as the API returns it (fields the list shows). */
export interface AffectedBooking {
  readonly id: string;
  readonly amenityId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly status: string;
}

export interface AffectedRow {
  readonly id: string;
  /** Property-local day, YYYY-MM-DD. */
  readonly day: string;
  /** Property-local time range, HH:mm–HH:mm. */
  readonly time: string;
  readonly status: string;
  /** Link to the booking by its UUID (ADR-0008: never a number). */
  readonly href: string;
}

/** OQ-53: one list row in the property's timezone. Pure; the server decides what is affected. */
export function affectedBookingRow(b: AffectedBooking, timeZone: string): AffectedRow {
  return {
    id: b.id,
    day: dayKey(b.startsAt, timeZone),
    time: `${timeOfDay(b.startsAt, timeZone)}–${timeOfDay(b.endsAt, timeZone)}`,
    status: b.status,
    href: `/app/bookings/${b.id}`,
  };
}

/** OQ-53: appends a further page in order; a booking already shown keeps its first position and is not repeated. */
export function mergeAffectedPages(
  shown: readonly AffectedBooking[],
  next: readonly AffectedBooking[],
): AffectedBooking[] {
  const seen = new Set(shown.map((b) => b.id));
  const extra = next.filter((b) => {
    if (seen.has(b.id)) return false;
    seen.add(b.id);
    return true;
  });
  return [...shown, ...extra];
}
