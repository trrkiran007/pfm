/**
 * m15: the value types and time-of-day helpers that the API presentation maps. The API reads them through this
 * package, so `apps/api` never imports the bookings domain directly (CLAUDE.md section 4, presentation).
 */
export { formatMinute, parseHhmm } from '@propsquare/domain-bookings';
export type {
  Amenity,
  Blackout,
  CancellationTier,
  PriceTable,
  Weekday,
  WeeklyWindow,
} from '@propsquare/domain-bookings';
