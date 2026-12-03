import { z } from '../zod';
import { UuidSchema } from '../common';
import { CanonicalPaise, CanonicalSignedPaise, allOrNone, paiseOf, sumPaise } from './paise';
import { lenientSchema } from './receivables';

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
//
// Producers strict, consumers lenient (OQ-128). Each widened I3 type keeps a plain lenient object in the registry (unknown keys
// stripped, so an I3 consumer is unaffected) and gains a strict producer schema with the payload refines
// (`<Name>ProducerPayloadSchema`). Each new I6 type is defined once as its strict producer schema with refines; the registry holds
// its lenient consumer form (`lenientSchema`: unknown keys ignored at any depth, every known field and refine still checked).
// Producers call `assertProducerEventPayload` (./paid-booking) before they append; the outbox append path enforces it for the
// five new types. Money is canonical digit-string paise (./paise). No names, numbers or free-text reasons: a `systemReason` is a
// closed code.

/** BR-BKG-05 / OQ-222 / OQ-217: the codes of a system decision (no initiator acted). */
// I6 slice 6 fix F1 (OQ-283, R28, additive): `settlement_refused`, a staff hold released because Receivables refused its
// settlement after the hold was placed (refund 0, previousStatus held).
const CancelSystemReason = z.enum(['payment_reversed', 'settlement_refused']);
const RejectSystemReason = z.enum(['not_decided_before_start']);

/** AMN-04 / OQ-208 / OQ-213 / OQ-215: the charge facts snapshotted at hold time; all present on a paid booking, none on a free one. */
const ChargeFacts = {
  accountId: UuidSchema.optional(),
  paymentOption: z.enum(['online', 'offline', 'account_credit', 'add_to_invoice']).optional(),
  chargeHeadId: UuidSchema.optional(),
  taxRateBp: z.number().int().min(0).max(10_000).optional(),
  feeMinor: CanonicalPaise.optional(),
  taxMinor: CanonicalPaise.optional(),
  roundOffMinor: CanonicalSignedPaise.optional(),
  depositMinor: CanonicalPaise.optional(),
};
const CHARGE_FACT_KEYS = Object.keys(ChargeFacts);
/** I6 slice 4 (AMN-04): a deposit-only charge (fee 0) has no fee line, so no charge head; every other fact is still required. */
const chargeFactsAllOrNone = (v: Record<string, unknown>, ctx: z.RefinementCtx) =>
  allOrNone(
    v,
    v.feeMinor === '0' && v.chargeHeadId === undefined
      ? CHARGE_FACT_KEYS.filter((k) => k !== 'chargeHeadId')
      : CHARGE_FACT_KEYS,
    ctx,
    'charge facts',
  );

const SETTLES_ON =
  'Receivables settles a paid booking on either event: `bookings.booking.confirmed.v1` (a booking confirmed directly) or ' +
  '`bookings.booking.approved.v1` (a staff-approval amenity); an approval never also emits confirmed, so each paid booking ' +
  'carries its charge facts on exactly one of the two.';

/**
 * `bookings.booking.confirmed.v1` (AMN-04, OQ-208, OQ-213, OQ-215; additive, optional): a paid confirmation carries the charge
 * facts snapshotted at hold time, so Receivables posts the booking invoice from them: the booking's account, how it is paid, the
 * charge head and its rate in basis points, and the fee, tax, round-off and deposit in paise. A free booking and every I3
 * payload carry none of them.
 */
export const BookingConfirmedPayloadSchema = BookingCorePayloadSchema.extend(ChargeFacts).describe(
  `Booking confirmed. ${SETTLES_ON}`,
);
export type BookingConfirmedPayload = z.infer<typeof BookingConfirmedPayloadSchema>;
/** F5 / F6: the confirmed producer parse: strict, charge facts all or none. */
export const BookingConfirmedProducerPayloadSchema =
  BookingConfirmedPayloadSchema.strict().superRefine(chargeFactsAllOrNone);

/**
 * `bookings.booking.approved.v1` (BKG-07, AMN-04, OQ-208; additive, optional): the lifecycle plus the same charge facts as
 * confirmed, with the same refines. Every I3 approved payload carries none of them.
 */
export const BookingApprovedPayloadSchema = BookingLifecyclePayloadSchema.extend(ChargeFacts).describe(
  `Booking approved. ${SETTLES_ON}`,
);
export type BookingApprovedPayload = z.infer<typeof BookingApprovedPayloadSchema>;
export const BookingApprovedProducerPayloadSchema =
  BookingApprovedPayloadSchema.strict().superRefine(chargeFactsAllOrNone);

const REFUND_SPLIT_KEYS = ['refundFeeMinor', 'refundTaxMinor', 'refundDepositMinor'] as const;

/**
 * `bookings.booking.cancelled.v1` (BR-BKG-05, OQ-209, OQ-217; additive, optional): the refund split into its fee, tax and deposit
 * parts beside the I3 total `refundMinor`, and `systemReason` when the system cancelled (no initiator: the released initiator
 * values stay consumer, staff and property). A free booking and every I3 payload carry none of them. This event never moves
 * money: a refund is credited only from `bookings.booking.refund-due.v1`.
 */
export const BookingCancelledPayloadSchema = BookingLifecyclePayloadSchema.extend({
  refundFeeMinor: CanonicalPaise.optional(),
  refundTaxMinor: CanonicalPaise.optional(),
  refundDepositMinor: CanonicalPaise.optional(),
  // I6 slice 5 fix F4 (OQ-268, additive): the signed round-off a full-basis refund returns, only with the split.
  refundRoundOffMinor: CanonicalSignedPaise.optional(),
  systemReason: CancelSystemReason.optional(),
  // I6 slice 4 fix F2 (OQ-212, additive, optional): the status the booking left, so Receivables releases a reservation only for a
  // cancellation before confirmation (held or pending approval).
  previousStatus: Status.exclude(['cancelled']).optional(),
}).describe(
  'Booking cancelled. It never moves money: the refund is credited only from bookings.booking.refund-due.v1. ' +
    'systemReason (payment_reversed, OQ-217; settlement_refused, OQ-283) is present exactly when the system cancelled, with no initiator. ' +
    'previousStatus (OQ-212) is the status the booking left.',
);
export type BookingCancelledPayload = z.infer<typeof BookingCancelledPayloadSchema>;
/** F5 / F6: strict; the split all or none and summing to the total; a system code exactly when there is no initiator. */
export const BookingCancelledProducerPayloadSchema = BookingCancelledPayloadSchema.strict().superRefine((v, ctx) => {
  allOrNone(v, REFUND_SPLIT_KEYS, ctx, 'refund split');
  if (v.refundRoundOffMinor !== undefined && v.refundFeeMinor === undefined)
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['refundRoundOffMinor'],
      message: 'a refund round-off only with the refund split',
    });
  if (v.refundFeeMinor !== undefined && v.refundTaxMinor !== undefined && v.refundDepositMinor !== undefined) {
    const sum = sumPaise(v.refundFeeMinor, v.refundTaxMinor, v.refundDepositMinor, v.refundRoundOffMinor ?? '0');
    const total = paiseOf(v.refundMinor);
    if (sum !== null && total !== null && sum !== total)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['refundMinor'],
        message: 'refund must equal fee + tax + deposit + round-off',
      });
  }
  if ((v.cancelInitiator === null) !== (v.systemReason !== undefined))
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['systemReason'],
      message: 'a system code exactly when the system cancelled (no initiator)',
    });
});

/**
 * `bookings.booking.rejected.v1` (BKG-07, OQ-222; additive, optional): `systemReason` `not_decided_before_start` when the system
 * rejected a pending paid booking at its start; a staff rejection carries none. Every I3 payload parses unchanged.
 */
export const BookingRejectedPayloadSchema = BookingLifecyclePayloadSchema.extend({
  systemReason: RejectSystemReason.optional(),
}).describe('Booking rejected. systemReason (not_decided_before_start, OQ-222) only when the system rejected it.');
export type BookingRejectedPayload = z.infer<typeof BookingRejectedPayloadSchema>;
export const BookingRejectedProducerPayloadSchema = BookingRejectedPayloadSchema.strict().superRefine((v, ctx) => {
  if (v.systemReason !== undefined && v.cancelInitiator !== null)
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['systemReason'],
      message: 'a system rejection has no initiator',
    });
});

export const BOOKING_PAYMENT_UNPLACED_V1 = 'bookings.booking.payment-unplaced.v1';
/** I6 slice 4 fix F12 (owner ruling R20, OQ-261): a confirmed booking's payment was reversed (for I7 staff notification). */
export const BOOKING_PAYMENT_REVERSED_V1 = 'bookings.booking.payment-reversed.v1';
export const BOOKING_REFUND_DUE_V1 = 'bookings.booking.refund-due.v1';
export const DEPOSIT_RELEASED_V1 = 'bookings.deposit.released.v1';

/**
 * BR-BKG-03 / OQ-216 / OQ-212: a booking payment that confirmed nothing; its money stays credit and its reservation is released.
 * The outcome is a stable code of the decision table: `booking_not_found` (no such booking in the tenant: the booking's status,
 * amenity, member and unit are then null), `booking_closed` (cancelled, rejected or otherwise closed), `slot_taken` (an
 * exclusive slot is taken), `capacity_full` (a shared amenity has no room left), `start_passed`, `amount_mismatch` (the amount
 * differs from the booking total), `capture_review` (the capture is flagged for review), `already_paid`, or `not_final` (a
 * non-final realisation, a cheque subject to realisation: confirms nothing and releases the reservation).
 */
const UNPLACED_DOC =
  'Booking payment unplaced. Outcomes: booking_not_found, booking_closed, slot_taken, capacity_full, start_passed, ' +
  'amount_mismatch, capture_review, already_paid, not_final (a non-final realisation confirms nothing and releases the ' +
  'reservation). The money stays account credit.';
export const BookingPaymentUnplacedPayloadSchema = z
  .object({
    bookingId: UuidSchema,
    amenityId: UuidSchema.nullable(),
    memberId: UuidSchema.nullable(),
    unitId: UuidSchema.nullable(),
    accountId: UuidSchema,
    paymentId: UuidSchema,
    amountMinor: CanonicalPaise,
    bookingStatus: Status.nullable(),
    outcome: z.enum([
      'booking_not_found',
      'booking_closed',
      'slot_taken',
      'capacity_full',
      'start_passed',
      'amount_mismatch',
      'capture_review',
      'already_paid',
      'not_final',
    ]),
  })
  .strict()
  .superRefine((v, ctx) => {
    const notFound = v.outcome === 'booking_not_found';
    for (const k of ['bookingStatus', 'amenityId', 'memberId'] as const)
      if ((v[k] === null) !== notFound)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [k],
          message: 'null exactly when the booking was not found',
        });
    if (notFound && v.unitId !== null)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['unitId'], message: 'null when the booking was not found' });
  })
  .describe(UNPLACED_DOC);
export type BookingPaymentUnplacedPayload = z.infer<typeof BookingPaymentUnplacedPayloadSchema>;

/**
 * OQ-217 / OQ-261 (owner ruling R20): the payment that confirmed a booking was reversed; the booking stays as it is, flagged
 * `payment_reversed_at` in the same transaction as this event (for the I7 staff notification). Ids and the instant only.
 */
export const BookingPaymentReversedPayloadSchema = z
  .object({
    bookingId: UuidSchema,
    paymentId: UuidSchema,
    amenityId: UuidSchema,
    occurredAt: IsoInstant,
  })
  .strict()
  .describe('Booking payment reversed: the booking stays as it is, flagged payment_reversed_at (OQ-217). Ids only.');
export type BookingPaymentReversedPayload = z.infer<typeof BookingPaymentReversedPayloadSchema>;

/**
 * BR-BKG-05 / OQ-209 / OQ-210 / BKG-07 / AMN-09 / OQ-222: the refund a paid booking is due on cancellation or rejection, split
 * into its fee, tax and deposit parts (each rounded half-up in the domain) and the total (refund = fee + tax + deposit);
 * Receivables credits it, capped at what the booking invoice received. The initiator is the consumer, staff, the property (a
 * property cancellation or a closure) or the system (a pending booking undecided at its start: `systemReason`
 * `not_decided_before_start`, present exactly then). This is the only money trigger for a cancellation or rejection refund:
 * `cancelled.v1` and `rejected.v1` never move money. Receivables credits it idempotent per booking id (one refund per booking,
 * however often the event is delivered).
 */
export const BookingRefundDuePayloadSchema = z
  .object({
    bookingId: UuidSchema,
    amenityId: UuidSchema,
    memberId: UuidSchema,
    unitId: UuidSchema.nullable(),
    // I6 slice 5 fix F7 (OQ-210): optional; Receivables places the refund from the booking invoice or the reservation.
    accountId: UuidSchema.optional(),
    status: z.enum(['cancelled', 'rejected']),
    // I6 slice 5 fix F5 (OQ-212, additive): the status the booking left.
    previousStatus: z.enum(['held', 'pending_approval', 'confirmed']).optional(),
    initiator: z.enum(['consumer', 'staff', 'property', 'system']),
    systemReason: RejectSystemReason.optional(),
    feeMinor: CanonicalPaise,
    taxMinor: CanonicalPaise,
    depositMinor: CanonicalPaise,
    // I6 slice 5 fix F4 (OQ-268, additive): the signed round-off a full-basis refund returns; absent means 0.
    roundOffMinor: CanonicalSignedPaise.optional(),
    refundMinor: CanonicalPaise,
  })
  .strict()
  .superRefine((v, ctx) => {
    const sum = sumPaise(v.feeMinor, v.taxMinor, v.depositMinor, v.roundOffMinor ?? '0');
    const total = paiseOf(v.refundMinor);
    if (sum !== null && total !== null && sum !== total)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['refundMinor'],
        message: 'refund must equal fee + tax + deposit + round-off',
      });
    if ((v.initiator === 'system') !== (v.systemReason !== undefined))
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['systemReason'],
        message: 'a system code exactly when the system initiated the refund',
      });
  })
  .describe(
    'Booking refund due: the only money trigger for a cancellation or rejection refund (cancelled.v1 and rejected.v1 never ' +
      'move money); refundMinor = fee + tax + deposit + roundOffMinor (the signed round-off only a full-basis refund returns, ' +
      'OQ-268). Receivables credits it idempotent per booking id: a booking_refund lot of at most the booking invoice total, ' +
      'applied first to the open balance of that invoice, so only what the invoice received becomes free credit (OQ-269); ' +
      'money only reserved is released instead. previousStatus is the status the booking left (OQ-212); accountId is optional ' +
      '(the invoice or the reservation names the account).',
  );
export type BookingRefundDuePayload = z.infer<typeof BookingRefundDuePayloadSchema>;

/**
 * BKG-12 / OQ-220 / OQ-221: a deposit decision after the event, in full, in part or not at all (forfeited: released 0), by staff
 * or by the system (the flag off releases it in full). `releasedMinor` is the requested release (held = released + deducted);
 * Receivables credits it as a `deposit_release` lot capped at the booking's deposit line actually received, net of reversals,
 * and reports the credited amount in `receivables.booking-refund.credited.v1` (origin `deposit_release`). The deduction's
 * reason stays on the deposit row, never in the event.
 */
export const DepositReleasedPayloadSchema = z
  .object({
    bookingId: UuidSchema,
    depositId: UuidSchema,
    amenityId: UuidSchema,
    memberId: UuidSchema,
    accountId: UuidSchema,
    state: z.enum(['released', 'partially_released', 'forfeited']),
    heldMinor: CanonicalPaise,
    releasedMinor: CanonicalPaise,
    deductedMinor: CanonicalPaise,
    decidedBy: z.enum(['staff', 'system']),
    version: z.number().int().min(1),
  })
  .strict()
  .superRefine((v, ctx) => {
    const held = paiseOf(v.heldMinor);
    const rel = paiseOf(v.releasedMinor);
    const ded = paiseOf(v.deductedMinor);
    if (held === null || rel === null || ded === null) return;
    const zero = BigInt(0);
    if (held !== rel + ded)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['heldMinor'],
        message: 'held must equal released + deducted',
      });
    const fits =
      v.state === 'released' ? ded === zero : v.state === 'forfeited' ? rel === zero : rel > zero && ded > zero;
    if (!fits)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['state'],
        message: 'released: nothing deducted; forfeited: nothing released; partially released: both above 0',
      });
  })
  .describe(
    'Deposit released: releasedMinor is the requested release; the credited amount (capped at the deposit received, net of ' +
      'reversals) is in receivables.booking-refund.credited.v1 with origin deposit_release.',
  );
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
  // I6 slice 0 (AMN-04, OQ-208, OQ-222): the lifecycle plus the optional charge facts, or the optional system code (additive).
  'bookings.booking.approved.v1': BookingApprovedPayloadSchema,
  'bookings.booking.rejected.v1': BookingRejectedPayloadSchema,
  // I6 slice 0 (BR-BKG-05, OQ-209, OQ-217): the lifecycle plus the optional refund split and system code (additive).
  'bookings.booking.cancelled.v1': BookingCancelledPayloadSchema,
  'bookings.booking.checked-in.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.completed.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.no-show.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.expired.v1': BookingLifecyclePayloadSchema,
  'bookings.booking.reminder-due.v1': ReminderDuePayloadSchema,
  'bookings.amenity.closed.v1': AmenityClosedPayloadSchema,
  // I6 slice 0 (ADR-0006, OQ-128): the paid-booking saga's bookings events in their lenient consumer form, contracts only until
  // their producers arrive (producers parse with the strict schemas above).
  [BOOKING_PAYMENT_UNPLACED_V1]: lenientSchema(BookingPaymentUnplacedPayloadSchema),
  // I6 slice 4 fix F12 (OQ-261): additive new type.
  [BOOKING_PAYMENT_REVERSED_V1]: lenientSchema(BookingPaymentReversedPayloadSchema),
  [BOOKING_REFUND_DUE_V1]: lenientSchema(BookingRefundDuePayloadSchema),
  [DEPOSIT_RELEASED_V1]: lenientSchema(DepositReleasedPayloadSchema),
};
