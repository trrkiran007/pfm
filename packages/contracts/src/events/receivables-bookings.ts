import { UuidSchema } from '../common';
import { z } from '../zod';
import { CalendarDate, CanonicalPaise, paiseOf, sumPaise } from './paise';

/**
 * I6 slice 0 (ADR-0006, OQ-128; OQ-210, OQ-212, OQ-213, OQ-220): the receivables events of the paid-booking saga, contracts only
 * (no producer or consumer yet), registered apart from the committed lists. Ids, days, states and canonical digit-string paise
 * only: never an invoice or receipt number, a name or a reason. Each schema is the strict producer parse with its payload
 * refines; consumers parse leniently (`parseEventPayloadLeniently`: unknown keys ignored at any depth, refines kept). The offline
 * refund payout event is deferred to I8 with OQ-211.
 */
export const BOOKING_REFUND_CREDITED_V1 = 'receivables.booking-refund.credited.v1';
export const BOOKING_CREDIT_RESERVED_V1 = 'receivables.booking-credit.reserved.v1';

const custom = z.ZodIssueCode.custom;

/**
 * OQ-210 / OQ-220 (coordinator default C11): credit given back for a booking, as a lot of its `origin`: a `booking_refund`
 * (the refund due on cancellation or rejection) or a `deposit_release` (a released deposit). The lot refers to the booking
 * invoice (null when the booking had none). Cap rule: a booking refund never credits more than the booking invoice actually
 * received, and a deposit release never credits more than the booking's deposit line actually received, net of reversals; so
 * `creditedMinor` is at most `requestedMinor` (the refund due, or the release requested in `bookings.deposit.released.v1`). The
 * part applied at once to the still-open booking invoice (add to invoice) is `appliedMinor`, at most the credited. Dated on the
 * posting day (ADR-0015 addendum E). The cap is enforced where the producer lands (deposit release: slice 8).
 */
export const BookingRefundCreditedPayloadSchema = z
  .object({
    bookingId: UuidSchema,
    accountId: UuidSchema,
    invoiceId: UuidSchema.nullable(),
    creditId: UuidSchema,
    origin: z.enum(['booking_refund', 'deposit_release']),
    requestedMinor: CanonicalPaise,
    creditedMinor: CanonicalPaise,
    appliedMinor: CanonicalPaise,
    creditedOn: CalendarDate,
  })
  .strict()
  .superRefine((v, ctx) => {
    const requested = paiseOf(v.requestedMinor);
    const credited = paiseOf(v.creditedMinor);
    const applied = paiseOf(v.appliedMinor);
    if (requested !== null && credited !== null && credited > requested)
      ctx.addIssue({ code: custom, path: ['creditedMinor'], message: 'credited must not exceed requested (the cap)' });
    if (credited !== null && applied !== null && applied > credited)
      ctx.addIssue({ code: custom, path: ['appliedMinor'], message: 'applied must not exceed credited' });
  })
  .describe(
    'Booking credit given back (origin booking_refund or deposit_release). A booking refund (OQ-269, as built): creditedMinor <= ' +
      'min(requestedMinor, the booking invoice total); the open balance of that invoice is settled first (appliedMinor), so ' +
      'creditedMinor - appliedMinor <= what the invoice had received. When the money was only reserved (no booking invoice: a ' +
      'booking never confirmed, or a not_postable charge) the released amount is reported, invoiceId is null and appliedMinor ' +
      'is 0. A deposit release is capped at the deposit line received net of reversals.',
  );
export type BookingRefundCreditedPayload = z.infer<typeof BookingRefundCreditedPayloadSchema>;

/** OQ-212 / OQ-213: one reserved lot: a booking payment's own lot (with its payment) or usable account credit (no payment). */
const ReservedLotSchema = z
  .object({
    creditId: UuidSchema,
    source: z.enum(['booking_payment', 'account_credit']),
    paymentId: UuidSchema.nullable(),
    amountMinor: CanonicalPaise,
  })
  .strict()
  .superRefine((v, ctx) => {
    if ((v.source === 'booking_payment') !== (v.paymentId !== null))
      ctx.addIssue({
        code: custom,
        path: ['paymentId'],
        message: 'a booking-payment lot names its payment; an account-credit lot names none',
      });
  });

/**
 * OQ-212 / OQ-213: credit reserved for one booking until Bookings decides, one event per reservation decision: the lots it
 * reserved (each lot once: its id, source, payment where the source is a booking payment, paise) and the total, which equals the
 * sum of the lots. A reservation reserves at least one lot.
 */
export const BookingCreditReservedPayloadSchema = z
  .object({
    reservationId: UuidSchema,
    bookingId: UuidSchema,
    accountId: UuidSchema,
    lots: z.array(ReservedLotSchema).min(1),
    totalReservedMinor: CanonicalPaise,
    reservedOn: CalendarDate,
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!Array.isArray(v.lots)) return;
    if (v.lots.length === 0) ctx.addIssue({ code: custom, path: ['lots'], message: 'at least one lot' });
    if (new Set(v.lots.map((l) => l.creditId)).size !== v.lots.length)
      ctx.addIssue({ code: custom, path: ['lots'], message: 'each lot once' });
    const sum = sumPaise(...v.lots.map((l) => l?.amountMinor));
    const total = paiseOf(v.totalReservedMinor);
    if (sum !== null && total !== null && sum !== total)
      ctx.addIssue({ code: custom, path: ['totalReservedMinor'], message: 'total must equal the sum of the lots' });
  });
export type BookingCreditReservedPayload = z.infer<typeof BookingCreditReservedPayloadSchema>;

/** I6 slice 0: the booking-credit events (ADR-0006), registered apart from the committed lists. */
export const BOOKING_CREDIT_EVENT_SCHEMAS = {
  [BOOKING_REFUND_CREDITED_V1]: BookingRefundCreditedPayloadSchema,
  [BOOKING_CREDIT_RESERVED_V1]: BookingCreditReservedPayloadSchema,
} as const;
