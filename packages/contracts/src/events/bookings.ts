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

// ---------- I6 slice 0 (ADR-0006, OQ-128): the paid-booking saga, contracts only (no producer or consumer yet) ----------

/** Paise as a digit string (BR-MNY-01); a round-off may be negative (BR-MNY-02, its own line). */
const Paise = z.string().regex(/^\d+$/, 'must be a non-negative integer in paise');
const SignedPaise = z.string().regex(/^-?\d+$/, 'must be an integer in paise');

/**
 * `bookings.booking.confirmed.v1` (AMN-04, OQ-208, OQ-213, OQ-215; additive, optional): a paid confirmation carries the charge
 * facts snapshotted at hold time, so Receivables posts the booking invoice from them: the booking's account, how it is paid, the
 * charge head and its rate in basis points, and the fee, tax, round-off and deposit in paise. A free booking and every I3
 * payload carry none of them.
 */
export const BookingConfirmedPayloadSchema = BookingCorePayloadSchema.extend({
  accountId: UuidSchema.optional(),
  paymentOption: z.enum(['online', 'offline', 'account_credit', 'add_to_invoice']).optional(),
  chargeHeadId: UuidSchema.optional(),
  taxRateBp: z.number().int().min(0).max(10_000).optional(),
  feeMinor: Paise.optional(),
  taxMinor: Paise.optional(),
  roundOffMinor: SignedPaise.optional(),
  depositMinor: Paise.optional(),
});
export type BookingConfirmedPayload = z.infer<typeof BookingConfirmedPayloadSchema>;

/**
 * `bookings.booking.cancelled.v1` (BR-BKG-05, OQ-209; additive, optional): the refund split into its fee, tax and deposit parts
 * beside the I3 total `refundMinor`. A free booking and every I3 payload carry none of them.
 */
export const BookingCancelledPayloadSchema = BookingLifecyclePayloadSchema.extend({
  refundFeeMinor: Paise.optional(),
  refundTaxMinor: Paise.optional(),
  refundDepositMinor: Paise.optional(),
});
export type BookingCancelledPayload = z.infer<typeof BookingCancelledPayloadSchema>;

export const BOOKING_PAYMENT_UNPLACED_V1 = 'bookings.booking.payment-unplaced.v1';
export const BOOKING_REFUND_DUE_V1 = 'bookings.booking.refund-due.v1';
export const DEPOSIT_RELEASED_V1 = 'bookings.deposit.released.v1';

/**
 * BR-BKG-03 / OQ-216 / OQ-212: a booking payment that confirmed nothing; its money stays credit and its reservation is released.
 * The outcome is a stable code of the decision table: the booking was cancelled, rejected or otherwise closed, the slot is taken,
 * the start has passed, the amount differs from the booking total, the capture is flagged for review, the booking is already
 * paid, or the payment is not final (a cheque subject to realisation).
 */
export const BookingPaymentUnplacedPayloadSchema = z.object({
  bookingId: UuidSchema,
  amenityId: UuidSchema,
  memberId: UuidSchema,
  unitId: UuidSchema.nullable(),
  accountId: UuidSchema,
  paymentId: UuidSchema,
  amountMinor: Paise,
  bookingStatus: Status,
  outcome: z.enum([
    'booking_closed',
    'slot_taken',
    'start_passed',
    'amount_mismatch',
    'capture_review',
    'already_paid',
    'not_final',
  ]),
});
export type BookingPaymentUnplacedPayload = z.infer<typeof BookingPaymentUnplacedPayloadSchema>;

/**
 * BR-BKG-05 / OQ-209 / OQ-210 / BKG-07 / AMN-09 / OQ-222: the refund a paid booking is due on cancellation or rejection, split
 * into its fee, tax and deposit parts (each rounded half-up in the domain) and the total; Receivables credits it, capped at what
 * the booking invoice received. The initiator is the consumer, staff, the property (a property cancellation or a closure) or the
 * system (a pending booking undecided at its start).
 */
export const BookingRefundDuePayloadSchema = z.object({
  bookingId: UuidSchema,
  amenityId: UuidSchema,
  memberId: UuidSchema,
  unitId: UuidSchema.nullable(),
  accountId: UuidSchema,
  status: z.enum(['cancelled', 'rejected']),
  initiator: z.enum(['consumer', 'staff', 'property', 'system']),
  feeMinor: Paise,
  taxMinor: Paise,
  depositMinor: Paise,
  refundMinor: Paise,
});
export type BookingRefundDuePayload = z.infer<typeof BookingRefundDuePayloadSchema>;

/**
 * BKG-12 / OQ-220 / OQ-221: a deposit released after the event, in full, in part or not at all (forfeited: released 0), by staff
 * or by the system (the flag off releases it in full). The deduction's reason stays on the deposit row, never in the event.
 */
export const DepositReleasedPayloadSchema = z.object({
  bookingId: UuidSchema,
  depositId: UuidSchema,
  amenityId: UuidSchema,
  memberId: UuidSchema,
  accountId: UuidSchema,
  state: z.enum(['released', 'partially_released', 'forfeited']),
  heldMinor: Paise,
  releasedMinor: Paise,
  deductedMinor: Paise,
  decidedBy: z.enum(['staff', 'system']),
  version: z.number().int().min(1),
});
export type DepositReleasedPayload = z.infer<typeof DepositReleasedPayloadSchema>;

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
  // I6 slice 0 (AMN-04, OQ-208): the core plus the optional charge facts (additive).
  'bookings.booking.confirmed.v1': BookingConfirmedPayloadSchema,
  'bookings.booking.pending-approval.v1': BookingCorePayloadSchema,
  'bookings.booking.approved.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.rejected.v1': BookingLifecyclePayloadSchema,
  // I6 slice 0 (BR-BKG-05, OQ-209): the lifecycle plus the optional refund split (additive).
  'bookings.booking.cancelled.v1': BookingCancelledPayloadSchema,
  'bookings.booking.checked-in.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.completed.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.no-show.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.expired.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.reminder-due.v1': ReminderDuePayloadSchema,
  'bookings.amenity.closed.v1': AmenityClosedPayloadSchema,
  // I6 slice 0 (ADR-0006): the paid-booking saga's bookings events, contracts only until their producers arrive.
  [BOOKING_PAYMENT_UNPLACED_V1]: BookingPaymentUnplacedPayloadSchema,
  [BOOKING_REFUND_DUE_V1]: BookingRefundDuePayloadSchema,
  [DEPOSIT_RELEASED_V1]: DepositReleasedPayloadSchema,
};
