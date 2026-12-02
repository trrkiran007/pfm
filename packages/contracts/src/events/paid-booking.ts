import type { z } from '../zod';
import {
  BOOKING_PAYMENT_REVERSED_V1,
  BOOKING_PAYMENT_UNPLACED_V1,
  BOOKING_REFUND_DUE_V1,
  BookingApprovedProducerPayloadSchema,
  BookingCancelledProducerPayloadSchema,
  BookingConfirmedProducerPayloadSchema,
  BookingPaymentReversedPayloadSchema,
  BookingPaymentUnplacedPayloadSchema,
  BookingRefundDuePayloadSchema,
  BookingRejectedProducerPayloadSchema,
  DEPOSIT_RELEASED_V1,
  DepositReleasedPayloadSchema,
} from './bookings';
import {
  BOOKING_CREDIT_RESERVED_V1,
  BOOKING_REFUND_CREDITED_V1,
  BookingCreditReservedPayloadSchema,
  BookingRefundCreditedPayloadSchema,
} from './receivables-bookings';

/**
 * I6 slice 0 fix (OQ-128, F5): producers strict, consumers lenient. The strict producer schema of every paid-booking event: the
 * five new I6 types and the four I3 types widened with optional I6 fields. The outbox append path
 * (`@propsquare/infrastructure-platform` `appendOutboxEvent`) enforces it for the five new types; a producer of a widened I3
 * type calls `assertProducerEventPayload` when it builds a payload carrying the I6 fields (slices 4, 5), so the released I3
 * producers keep their path unchanged. Consumers keep the lenient registries.
 */
export const PAID_BOOKING_PRODUCER_SCHEMAS: Readonly<Record<string, z.ZodTypeAny>> = {
  [BOOKING_PAYMENT_UNPLACED_V1]: BookingPaymentUnplacedPayloadSchema,
  [BOOKING_PAYMENT_REVERSED_V1]: BookingPaymentReversedPayloadSchema,
  [BOOKING_REFUND_DUE_V1]: BookingRefundDuePayloadSchema,
  [DEPOSIT_RELEASED_V1]: DepositReleasedPayloadSchema,
  [BOOKING_REFUND_CREDITED_V1]: BookingRefundCreditedPayloadSchema,
  [BOOKING_CREDIT_RESERVED_V1]: BookingCreditReservedPayloadSchema,
  'bookings.booking.confirmed.v1': BookingConfirmedProducerPayloadSchema,
  'bookings.booking.approved.v1': BookingApprovedProducerPayloadSchema,
  'bookings.booking.cancelled.v1': BookingCancelledProducerPayloadSchema,
  'bookings.booking.rejected.v1': BookingRejectedProducerPayloadSchema,
};

/** The new I6 event types: no released producer, so the outbox append path checks every one strictly. */
export const PAID_BOOKING_NEW_EVENT_TYPES: readonly string[] = [
  BOOKING_PAYMENT_UNPLACED_V1,
  BOOKING_REFUND_DUE_V1,
  DEPOSIT_RELEASED_V1,
  BOOKING_REFUND_CREDITED_V1,
  BOOKING_CREDIT_RESERVED_V1,
  // I6 slice 4 fix F12 (OQ-261).
  BOOKING_PAYMENT_REVERSED_V1,
];

/** The strict producer parse of a paid-booking event payload; throws for a type that has no producer schema here. */
export function parseProducerEventPayload(type: string, payload: unknown): z.SafeParseReturnType<unknown, unknown> {
  const schema = PAID_BOOKING_PRODUCER_SCHEMAS[type];
  if (!schema) throw new Error(`no producer schema for ${type}`);
  return schema.safeParse(payload);
}

/**
 * Throws unless the payload matches the strict producer schema of its type. The message names the type and the offending
 * fields, never a value (CLAUDE.md section 10).
 */
export function assertProducerEventPayload(type: string, payload: unknown): void {
  const parsed = parseProducerEventPayload(type, payload);
  if (parsed.success) return;
  const fields = [...new Set(parsed.error.issues.map((i) => (i.path.length ? i.path.join('.') : '(payload)')))];
  throw new Error(`payload of ${type} does not match its producer contract: ${fields.join(', ')}`);
}
