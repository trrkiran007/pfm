import { UuidSchema } from '../common';
import { z } from '../zod';

/**
 * I6 slice 0 (ADR-0006, OQ-128; OQ-210, OQ-212, OQ-213): the receivables events of the paid-booking saga, contracts only (no
 * producer or consumer yet), registered apart from the committed lists. Ids, days, states and digit-string paise only: never an
 * invoice or receipt number, a name or a reason. Strict for producers and tests; consumers parse leniently
 * (`parseEventPayloadLeniently`). The offline refund payout event is deferred to I8 with OQ-211.
 */
export const BOOKING_REFUND_CREDITED_V1 = 'receivables.booking-refund.credited.v1';
export const BOOKING_CREDIT_RESERVED_V1 = 'receivables.booking-credit.reserved.v1';

const Paise = z.string().regex(/^\d+$/);
const LocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * OQ-210: a booking refund credited to the account as a `booking_refund` lot referring to the booking invoice (null when the
 * booking had none), capped at what the invoice received (`creditedMinor` at most `requestedMinor`); the part applied at once to
 * the still-open booking invoice (add to invoice) is `appliedMinor`. Dated on the posting day (ADR-0015 addendum E).
 */
export const BookingRefundCreditedPayloadSchema = z
  .object({
    bookingId: UuidSchema,
    accountId: UuidSchema,
    invoiceId: UuidSchema.nullable(),
    creditId: UuidSchema,
    requestedMinor: Paise,
    creditedMinor: Paise,
    appliedMinor: Paise,
    creditedOn: LocalDate,
  })
  .strict();
export type BookingRefundCreditedPayload = z.infer<typeof BookingRefundCreditedPayloadSchema>;

/**
 * OQ-212 / OQ-213: credit reserved for one booking until Bookings decides: the booking payment's own lot (`booking_payment`, with
 * its payment) or the account's usable credit chosen as "pay from credit" (`account_credit`, no payment). One event per reserved
 * lot: credit spanning several lots is several reservations of one booking.
 */
export const BookingCreditReservedPayloadSchema = z
  .object({
    reservationId: UuidSchema,
    bookingId: UuidSchema,
    accountId: UuidSchema,
    source: z.enum(['booking_payment', 'account_credit']),
    paymentId: UuidSchema.nullable(),
    creditId: UuidSchema,
    amountMinor: Paise,
    reservedOn: LocalDate,
  })
  .strict();
export type BookingCreditReservedPayload = z.infer<typeof BookingCreditReservedPayloadSchema>;

/** I6 slice 0: the booking-credit events (ADR-0006), registered apart from the committed lists. */
export const BOOKING_CREDIT_EVENT_SCHEMAS = {
  [BOOKING_REFUND_CREDITED_V1]: BookingRefundCreditedPayloadSchema,
  [BOOKING_CREDIT_RESERVED_V1]: BookingCreditReservedPayloadSchema,
} as const;
