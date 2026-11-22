/**
 * Published interface of the bookings context (ADR-0005). Other contexts depend on THIS file only. Queries are
 * read-only and may be stale. Commands are added in slice 3 with the booking core (eligibility for the
 * receivables defaulter check, and the notification events of slice 5).
 */
export type { AmenityStatus, BookingMode } from '@propsquare/domain-bookings';
