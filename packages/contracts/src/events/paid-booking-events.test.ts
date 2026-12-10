import { describe, expect, it } from 'vitest';
import {
  BOOKING_PAYMENT_UNPLACED_V1,
  BOOKING_REFUND_DUE_V1,
  BOOKINGS_EVENT_SCHEMAS,
  BookingCancelledPayloadSchema,
  BookingConfirmedPayloadSchema,
  BookingCorePayloadSchema,
  BookingLifecyclePayloadSchema,
  BookingPaymentUnplacedPayloadSchema,
  BookingRefundDuePayloadSchema,
  BookingRejectedPayloadSchema,
  DEPOSIT_RELEASED_V1,
  DepositReleasedPayloadSchema,
} from './bookings';
import { EVENT_TYPE_RE } from './envelope';
import { parseEventPayloadLeniently } from './receivables';
import {
  BOOKING_CREDIT_EVENT_SCHEMAS,
  BOOKING_CREDIT_RESERVED_V1,
  BOOKING_REFUND_CREDITED_V1,
  BookingCreditReservedPayloadSchema,
  BookingRefundCreditedPayloadSchema,
} from './receivables-bookings';

/**
 * I6 slice 0 contracts (ADR-0006, OQ-128, CLAUDE.md sections 9 and 10; BR-BKG-03, BR-BKG-05, BKG-12, OQ-209, OQ-210, OQ-212,
 * OQ-213, OQ-216, OQ-220): the payloads of the paid-booking saga, schemas and synthetic examples only; no producer or consumer
 * yet. Ids, states and digit-string paise only: never a name, a document number or a reason. Producers parse strictly (the
 * bookings payloads with `.strict()`, as the bookings producer tests do; the receivables payloads are strict schemas);
 * consumers parse leniently. The additive optional fields of `bookings.booking.confirmed.v1` and `bookings.booking.cancelled.v1`
 * leave every I3 payload parsing as before.
 */
const ID = '0195f3a0-0000-7000-8000-000000000001';
const OTHER = '0195f3a0-0000-7000-8000-000000000002';
const THIRD = '0195f3a0-0000-7000-8000-000000000003';
const FORBIDDEN = /name|number|reason|mobile|email|token|reference|description|text|note/i;
/** F5: the new payloads are strict schemas with refines; their keys are the inner object's. */
const shapeOf = (s: unknown): Record<string, unknown> =>
  (s as { innerType?: () => unknown }).innerType
    ? shapeOf((s as { innerType: () => unknown }).innerType())
    : (s as { shape: Record<string, unknown> }).shape;
const isCode = (v: unknown): boolean => {
  const inner = (v as { unwrap?: () => unknown }).unwrap ? (v as { unwrap: () => unknown }).unwrap() : v;
  return Array.isArray((inner as { options?: unknown }).options);
};

/** The I3 payloads exactly as the bookings producer emits them today. */
const CORE = {
  bookingId: ID,
  amenityId: OTHER,
  memberId: THIRD,
  unitId: null,
  startsAt: '2026-12-05T12:30:00.000Z',
  endsAt: '2026-12-05T16:30:00.000Z',
  headCount: 1,
  status: 'confirmed',
  createdByKind: 'consumer',
};
const CANCELLED = { ...CORE, status: 'cancelled', cancelInitiator: 'consumer', refundMinor: '0' };

const confirmedPaid = {
  ...CORE,
  accountId: OTHER,
  paymentOption: 'online',
  chargeHeadId: THIRD,
  taxRateBp: 1800,
  feeMinor: '150000',
  taxMinor: '27000',
  roundOffMinor: '0',
  depositMinor: '500000',
};
const cancelledPaid = {
  ...CANCELLED,
  refundMinor: '677000',
  refundFeeMinor: '150000',
  refundTaxMinor: '27000',
  refundDepositMinor: '500000',
};
const unplaced = {
  bookingId: ID,
  amenityId: OTHER,
  memberId: THIRD,
  unitId: null,
  accountId: OTHER,
  paymentId: THIRD,
  amountMinor: '677000',
  bookingStatus: 'expired',
  outcome: 'slot_taken',
};
const refundDue = {
  bookingId: ID,
  amenityId: OTHER,
  memberId: THIRD,
  unitId: null,
  accountId: OTHER,
  status: 'cancelled',
  initiator: 'consumer',
  feeMinor: '75000',
  taxMinor: '13500',
  depositMinor: '500000',
  refundMinor: '588500',
};
const released = {
  bookingId: ID,
  depositId: OTHER,
  amenityId: THIRD,
  memberId: THIRD,
  accountId: OTHER,
  state: 'partially_released',
  heldMinor: '500000',
  releasedMinor: '400000',
  deductedMinor: '100000',
  decidedBy: 'staff',
  version: 2,
};
const credited = {
  bookingId: ID,
  accountId: OTHER,
  invoiceId: THIRD,
  creditId: OTHER,
  origin: 'booking_refund',
  requestedMinor: '588500',
  creditedMinor: '588500',
  appliedMinor: '0',
  creditedOn: '2026-12-02',
};
const reserved = {
  reservationId: ID,
  bookingId: OTHER,
  accountId: THIRD,
  lots: [{ creditId: THIRD, source: 'booking_payment', paymentId: OTHER, amountMinor: '677000' }],
  totalReservedMinor: '677000',
  reservedOn: '2026-12-01',
};

describe('ADR-0006 the I6 event types', () => {
  it('ADR-0006: each new type is named by the envelope rule', () => {
    expect(BOOKING_PAYMENT_UNPLACED_V1).toBe('bookings.booking.payment-unplaced.v1');
    expect(BOOKING_REFUND_DUE_V1).toBe('bookings.booking.refund-due.v1');
    expect(DEPOSIT_RELEASED_V1).toBe('bookings.deposit.released.v1');
    expect(BOOKING_REFUND_CREDITED_V1).toBe('receivables.booking-refund.credited.v1');
    expect(BOOKING_CREDIT_RESERVED_V1).toBe('receivables.booking-credit.reserved.v1');
    for (const t of [
      BOOKING_PAYMENT_UNPLACED_V1,
      BOOKING_REFUND_DUE_V1,
      DEPOSIT_RELEASED_V1,
      BOOKING_REFUND_CREDITED_V1,
      BOOKING_CREDIT_RESERVED_V1,
    ])
      expect(EVENT_TYPE_RE.test(t), t).toBe(true);
  });

  it('ADR-0006: the bookings registry gains the three bookings types and the charge-carrying confirmed and cancelled schemas; every I3 entry stays', () => {
    // F5: the registry holds the lenient consumer form of each new strict producer schema.
    expect(BOOKINGS_EVENT_SCHEMAS[BOOKING_PAYMENT_UNPLACED_V1]!.parse({ ...unplaced, laterField: 1 })).toEqual(
      unplaced,
    );
    expect(BOOKINGS_EVENT_SCHEMAS[BOOKING_REFUND_DUE_V1]!.parse({ ...refundDue, laterField: 1 })).toEqual(refundDue);
    expect(BOOKINGS_EVENT_SCHEMAS[DEPOSIT_RELEASED_V1]!.parse({ ...released, laterField: 1 })).toEqual(released);
    expect(BOOKINGS_EVENT_SCHEMAS['bookings.booking.confirmed.v1']).toBe(BookingConfirmedPayloadSchema);
    expect(BOOKINGS_EVENT_SCHEMAS['bookings.booking.cancelled.v1']).toBe(BookingCancelledPayloadSchema);
    expect(BOOKINGS_EVENT_SCHEMAS['bookings.booking.created.v1']).toBe(BookingCorePayloadSchema);
    expect(BOOKINGS_EVENT_SCHEMAS['bookings.booking.rejected.v1']).toBe(BookingRejectedPayloadSchema);
  });

  it('ADR-0006: the receivables booking-credit events are registered apart from the committed lists, and nothing else is', () => {
    expect(Object.keys(BOOKING_CREDIT_EVENT_SCHEMAS).sort()).toEqual(
      [BOOKING_CREDIT_RESERVED_V1, BOOKING_REFUND_CREDITED_V1].sort(),
    );
    expect(BOOKING_CREDIT_EVENT_SCHEMAS[BOOKING_REFUND_CREDITED_V1]).toBe(BookingRefundCreditedPayloadSchema);
    expect(BOOKING_CREDIT_EVENT_SCHEMAS[BOOKING_CREDIT_RESERVED_V1]).toBe(BookingCreditReservedPayloadSchema);
  });
});

describe('OQ-128 old payloads still parse after the additive fields', () => {
  it('OQ-128: an I3 confirmed payload parses unchanged with the new confirmed schema, strictly and leniently', () => {
    expect(BookingConfirmedPayloadSchema.strict().parse(CORE)).toEqual(CORE);
    expect(BookingConfirmedPayloadSchema.parse(CORE)).toEqual(CORE);
    expect(BookingCorePayloadSchema.parse(CORE)).toEqual(CORE);
  });

  it('OQ-128: an I3 cancelled payload parses unchanged with the new cancelled schema, strictly and leniently', () => {
    expect(BookingCancelledPayloadSchema.strict().parse(CANCELLED)).toEqual(CANCELLED);
    expect(BookingCancelledPayloadSchema.parse(CANCELLED)).toEqual(CANCELLED);
    expect(BookingLifecyclePayloadSchema.parse(CANCELLED)).toEqual(CANCELLED);
  });

  it('OQ-128: a paid confirmed or cancelled payload still parses with the I3 schemas a consumer may hold (the new keys are stripped)', () => {
    expect(BookingCorePayloadSchema.parse(confirmedPaid)).toEqual(CORE);
    expect(BookingLifecyclePayloadSchema.parse(cancelledPaid)).toEqual({ ...CANCELLED, refundMinor: '677000' });
  });
});

describe('AMN-04 / OQ-208 bookings.booking.confirmed.v1 charge facts (additive, optional)', () => {
  it('AMN-04: a paid confirmation carries the account, the payment option, the charge head, the tax rate and the paise parts', () => {
    expect(BookingConfirmedPayloadSchema.strict().parse(confirmedPaid)).toEqual(confirmedPaid);
  });

  it('BKG-06 / OQ-213: the payment option is one of online, offline, account credit and add to invoice', () => {
    for (const paymentOption of ['online', 'offline', 'account_credit', 'add_to_invoice'])
      expect(BookingConfirmedPayloadSchema.safeParse({ ...confirmedPaid, paymentOption }).success, paymentOption).toBe(
        true,
      );
    expect(BookingConfirmedPayloadSchema.safeParse({ ...confirmedPaid, paymentOption: 'cheque' }).success).toBe(false);
  });

  it('BR-MNY-01: money is a digit string of paise; the tax rate is whole basis points from 0 to 10000', () => {
    for (const k of ['feeMinor', 'taxMinor', 'roundOffMinor', 'depositMinor'])
      // The round-off alone may be negative (BR-MNY-02, the next test); every part is a whole number of paise.
      for (const bad of k === 'roundOffMinor' ? [150000, '1500.00', ''] : [150000, '1500.00', '-1', ''])
        expect(BookingConfirmedPayloadSchema.safeParse({ ...confirmedPaid, [k]: bad }).success, `${k} ${bad}`).toBe(
          false,
        );
    for (const bad of [-1, 10001, 18.5])
      expect(BookingConfirmedPayloadSchema.safeParse({ ...confirmedPaid, taxRateBp: bad }).success, String(bad)).toBe(
        false,
      );
  });

  it('BR-MNY-02: a round-off may be negative paise (its own line); still a whole number', () => {
    expect(BookingConfirmedPayloadSchema.safeParse({ ...confirmedPaid, roundOffMinor: '-40' }).success).toBe(true);
    expect(BookingConfirmedPayloadSchema.safeParse({ ...confirmedPaid, roundOffMinor: '-0.4' }).success).toBe(false);
  });
});

describe('BR-BKG-05 / OQ-209 bookings.booking.cancelled.v1 refund split (additive, optional)', () => {
  it('BR-BKG-05: a paid cancellation names the fee, tax and deposit parts beside the I3 total', () => {
    expect(BookingCancelledPayloadSchema.strict().parse(cancelledPaid)).toEqual(cancelledPaid);
    for (const k of ['refundFeeMinor', 'refundTaxMinor', 'refundDepositMinor'])
      expect(BookingCancelledPayloadSchema.safeParse({ ...cancelledPaid, [k]: 10.5 }).success, k).toBe(false);
  });
});

describe('BR-BKG-03 / OQ-216 bookings.booking.payment-unplaced.v1', () => {
  it('BR-BKG-03: an unplaced payment names the booking, the payment, the account, the amount, the booking status and an outcome code', () => {
    expect(BookingPaymentUnplacedPayloadSchema.parse(unplaced)).toEqual(unplaced);
  });

  it('OQ-216: every case the decision table leaves unplaced has its outcome code; nothing else', () => {
    for (const outcome of [
      'booking_closed',
      'slot_taken',
      'capacity_full',
      'start_passed',
      'amount_mismatch',
      'capture_review',
      'already_paid',
      'not_final',
    ])
      expect(BookingPaymentUnplacedPayloadSchema.safeParse({ ...unplaced, outcome }).success, outcome).toBe(true);
    expect(BookingPaymentUnplacedPayloadSchema.safeParse({ ...unplaced, outcome: 'other' }).success).toBe(false);
  });
});

describe('BR-BKG-05 / OQ-209 / OQ-222 bookings.booking.refund-due.v1', () => {
  it('BR-BKG-05: a refund due names the fee, tax and deposit parts, the total, the status and the initiator', () => {
    expect(BookingRefundDuePayloadSchema.parse(refundDue)).toEqual(refundDue);
  });

  it('AMN-09 / BKG-07 / OQ-222: a cancellation or a rejection, by the consumer, staff, the property or the system', () => {
    for (const status of ['cancelled', 'rejected'])
      for (const initiator of ['consumer', 'staff', 'property', 'system'])
        expect(
          BookingRefundDuePayloadSchema.safeParse({
            ...refundDue,
            status,
            initiator,
            ...(initiator === 'system' ? { systemReason: 'not_decided_before_start' } : {}),
          }).success,
          `${status} ${initiator}`,
        ).toBe(true);
    expect(BookingRefundDuePayloadSchema.safeParse({ ...refundDue, status: 'confirmed' }).success).toBe(false);
  });
});

describe('BKG-12 / OQ-220 bookings.deposit.released.v1', () => {
  it('BKG-12: a release names the held, released and deducted paise, the deposit state, who decided and the version', () => {
    expect(DepositReleasedPayloadSchema.parse(released)).toEqual(released);
    for (const [state, releasedMinor, deductedMinor] of [
      ['released', '500000', '0'],
      ['partially_released', '400000', '100000'],
      ['forfeited', '0', '500000'],
    ])
      expect(
        DepositReleasedPayloadSchema.safeParse({ ...released, state, releasedMinor, deductedMinor }).success,
        state,
      ).toBe(true);
    expect(DepositReleasedPayloadSchema.safeParse({ ...released, state: 'held' }).success).toBe(false);
    expect(DepositReleasedPayloadSchema.safeParse({ ...released, decidedBy: 'system' }).success).toBe(true);
  });
});

describe('OQ-210 receivables.booking-refund.credited.v1 and OQ-212 / OQ-213 receivables.booking-credit.reserved.v1', () => {
  it('OQ-210: a refund credited names the booking invoice, the credit lot, the paise asked, credited (capped) and applied, and the day', () => {
    expect(BookingRefundCreditedPayloadSchema.parse(credited)).toEqual(credited);
    expect(BookingRefundCreditedPayloadSchema.safeParse({ ...credited, invoiceId: null }).success).toBe(true);
  });

  it('OQ-212 / OQ-213: a reservation names the booking, the account, its source, the lot and the paise; the payment only for a booking payment', () => {
    expect(BookingCreditReservedPayloadSchema.parse(reserved)).toEqual(reserved);
    const fromCredit = {
      ...reserved,
      lots: [{ creditId: THIRD, source: 'account_credit', paymentId: null, amountMinor: '677000' }],
    };
    expect(BookingCreditReservedPayloadSchema.parse(fromCredit)).toEqual(fromCredit);
    expect(
      BookingCreditReservedPayloadSchema.safeParse({ ...reserved, lots: [{ ...reserved.lots[0], source: 'gateway' }] })
        .success,
    ).toBe(false);
  });
});

describe('OQ-128 / CLAUDE.md section 10: producers strict, consumers lenient, no personal data', () => {
  const strictCases = [
    ['payment-unplaced', BookingPaymentUnplacedPayloadSchema, unplaced],
    ['refund-due', BookingRefundDuePayloadSchema, refundDue],
    ['deposit released', DepositReleasedPayloadSchema, released],
    ['confirmed', BookingConfirmedPayloadSchema.strict(), confirmedPaid],
    ['cancelled', BookingCancelledPayloadSchema.strict(), cancelledPaid],
    ['refund credited', BookingRefundCreditedPayloadSchema, credited],
    ['credit reserved', BookingCreditReservedPayloadSchema, reserved],
  ] as const;

  it.each(strictCases)(
    'OQ-128: the %s producer parse refuses a name, a number or a reason',
    (_label, schema, payload) => {
      for (const extra of [{ memberName: 'Synthetic Person' }, { number: 'INV/2627/000001' }, { reason: 'free text' }])
        expect(schema.safeParse({ ...payload, ...extra }).success, JSON.stringify(extra)).toBe(false);
    },
  );

  it('OQ-128: a consumer parses each payload leniently: an unknown key is ignored and every known field still checked', () => {
    const lenient = [
      [BookingPaymentUnplacedPayloadSchema, unplaced],
      [BookingRefundDuePayloadSchema, refundDue],
      [DepositReleasedPayloadSchema, released],
      [BookingConfirmedPayloadSchema, confirmedPaid],
      [BookingCancelledPayloadSchema, cancelledPaid],
      [BookingRefundCreditedPayloadSchema, credited],
      [BookingCreditReservedPayloadSchema, reserved],
    ] as const;
    for (const [schema, payload] of lenient) {
      const parsed = parseEventPayloadLeniently(schema, { ...payload, laterField: 'x' });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data).toEqual(payload);
      expect(parseEventPayloadLeniently(schema, { ...payload, bookingId: 'not-a-uuid' }).success).toBe(false);
    }
  });

  it('CLAUDE.md section 10 / ADR-0008: no field of a new or widened payload is named for a name, a number or a reason', () => {
    for (const schema of [
      BookingPaymentUnplacedPayloadSchema,
      BookingRefundDuePayloadSchema,
      DepositReleasedPayloadSchema,
      BookingConfirmedPayloadSchema,
      BookingCancelledPayloadSchema,
      BookingRefundCreditedPayloadSchema,
      BookingCreditReservedPayloadSchema,
    ])
      // F2: `systemReason` is a closed code (an enum), never free text; any other such key fails.
      expect(
        Object.entries(shapeOf(schema))
          .filter(([k, v]) => FORBIDDEN.test(k) && !isCode(v))
          .map(([k]) => k),
      ).toEqual([]);
  });

  it('BR-MNY-01: every paise field of the new payloads is a digit string, never a number', () => {
    for (const [schema, payload, key] of [
      [BookingPaymentUnplacedPayloadSchema, unplaced, 'amountMinor'],
      [BookingRefundDuePayloadSchema, refundDue, 'refundMinor'],
      [DepositReleasedPayloadSchema, released, 'releasedMinor'],
      [BookingRefundCreditedPayloadSchema, credited, 'creditedMinor'],
      [BookingCreditReservedPayloadSchema, reserved, 'totalReservedMinor'],
    ] as const)
      expect(schema.safeParse({ ...payload, [key]: 100 }).success, key).toBe(false);
  });
});
