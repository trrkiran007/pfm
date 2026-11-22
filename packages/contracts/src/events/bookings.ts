import { z } from '../zod';
import { UuidSchema } from '../common';

/**
 * Payload schemas of the bookings context's outbox events (ADR-0006, CLAUDE.md section 9). Identifiers, status, dates
 * and paise only: no names, contacts or free text (CLAUDE.md section 10). Changes are additive; a breaking change is
 * a new `v<n>`. The worker parses every payload with these schemas before a consumer acts on it.
 */

const IsoInstant = z.string().datetime();
const Status = z.enum([
  'held',
  'pending_approval',
  'confirmed',
  'checked_in',
  'completed',
  'no_show',
  'cancelled',
  'rejected',
  'expired',
]);

/** created, confirmed and pending-approval: the booking as it was accepted (bookingPayload). */
export const BookingCorePayloadSchema = z.object({
  bookingId: UuidSchema,
  amenityId: UuidSchema,
  memberId: UuidSchema,
  unitId: UuidSchema.nullable(),
  startsAt: IsoInstant,
  endsAt: IsoInstant,
  headCount: z.number().int().min(1),
  status: Status,
  createdByKind: z.enum(['consumer', 'staff']),
});
export type BookingCorePayload = z.infer<typeof BookingCorePayloadSchema>;

/** Lifecycle transitions: the core plus who cancelled and the refund in integer paise (BR-BKG-05). */
export const BookingLifecyclePayloadSchema = BookingCorePayloadSchema.extend({
  cancelInitiator: z.enum(['consumer', 'staff', 'property']).nullable(),
  refundMinor: z.string().regex(/^\d+$/, 'must be a non-negative integer in paise'),
});
export type BookingLifecyclePayload = z.infer<typeof BookingLifecyclePayloadSchema>;

/** BKG-10: one reminder of a confirmed booking, due `offsetHours` before the start. */
export const ReminderDuePayloadSchema = z.object({
  bookingId: UuidSchema,
  amenityId: UuidSchema,
  memberId: UuidSchema,
  startsAt: IsoInstant,
  endsAt: IsoInstant,
  offsetHours: z.number().int().min(1).max(168),
});
export type ReminderDuePayload = z.infer<typeof ReminderDuePayloadSchema>;

/** AMN-09: one maintenance closure and the bookings it cancelled (each also has its own cancelled event). */
export const AmenityClosedPayloadSchema = z.object({
  amenityId: UuidSchema,
  blackoutId: UuidSchema,
  startsAt: IsoInstant,
  endsAt: IsoInstant,
  cancelledBookingIds: z.array(UuidSchema),
});
export type AmenityClosedPayload = z.infer<typeof AmenityClosedPayloadSchema>;

/**
 * Registry of the bookings event payloads, keyed by the event type (`<context>.<aggregate>.<event>.v<n>`). Every type
 * the bookings context emits has an entry; the worker's consumers and the tests read it.
 */
export const BOOKINGS_EVENT_SCHEMAS: Readonly<Record<string, z.ZodTypeAny>> = {
  'bookings.booking.created.v1': BookingCorePayloadSchema,
  'bookings.booking.confirmed.v1': BookingCorePayloadSchema,
  'bookings.booking.pending-approval.v1': BookingCorePayloadSchema,
  'bookings.booking.approved.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.rejected.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.cancelled.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.checked-in.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.completed.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.no-show.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.expired.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.reminder-due.v1': ReminderDuePayloadSchema,
  'bookings.amenity.closed.v1': AmenityClosedPayloadSchema,
};
