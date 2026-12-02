import { describe, expect, it } from 'vitest';
import {
  BOOKINGS_EVENT_SCHEMAS,
  BOOKING_PAYMENT_REVERSED_V1,
  BOOKING_PAYMENT_UNPLACED_V1,
  BOOKING_REFUND_DUE_V1,
  BookingApprovedPayloadSchema,
  BookingApprovedProducerPayloadSchema,
  BookingCancelledPayloadSchema,
  BookingCancelledProducerPayloadSchema,
  BookingConfirmedPayloadSchema,
  BookingConfirmedProducerPayloadSchema,
  BookingLifecyclePayloadSchema,
  BookingPaymentUnplacedPayloadSchema,
  BookingRefundDuePayloadSchema,
  BookingRejectedPayloadSchema,
  BookingRejectedProducerPayloadSchema,
  DEPOSIT_RELEASED_V1,
  DepositReleasedPayloadSchema,
} from './bookings';
import {
  PAID_BOOKING_NEW_EVENT_TYPES,
  PAID_BOOKING_PRODUCER_SCHEMAS,
  assertProducerEventPayload,
  parseProducerEventPayload,
} from './paid-booking';
import { parseEventPayloadLeniently } from './receivables';
import {
  BOOKING_CREDIT_RESERVED_V1,
  BOOKING_REFUND_CREDITED_V1,
  BookingCreditReservedPayloadSchema,
  BookingRefundCreditedPayloadSchema,
} from './receivables-bookings';

/**
 * I6 slice 0 fix pass (architect M1 to M4, m1 to m4; contract-tester Minor 1 to 3): the paid-booking event contracts made
 * exact before any producer exists. Producers parse strictly with every payload refine; consumers parse leniently (unknown keys
 * ignored, every known field and refine still checked). Every released I3 and I5 payload parses exactly as before. Synthetic
 * ids only.
 */
const ID = '0195f3a0-0000-7000-8000-000000000001';
const OTHER = '0195f3a0-0000-7000-8000-000000000002';
const THIRD = '0195f3a0-0000-7000-8000-000000000003';
const FOURTH = '0195f3a0-0000-7000-8000-000000000004';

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
const LIFE = { ...CORE, cancelInitiator: null, refundMinor: '0' };
const CHARGE = {
  accountId: OTHER,
  paymentOption: 'online',
  chargeHeadId: THIRD,
  taxRateBp: 1800,
  feeMinor: '150000',
  taxMinor: '27000',
  roundOffMinor: '0',
  depositMinor: '500000',
};
const CHARGE_KEYS = Object.keys(CHARGE);
const confirmedPaid = { ...CORE, ...CHARGE };
const approvedPaid = { ...LIFE, ...CHARGE };
const CANCELLED = { ...CORE, status: 'cancelled', cancelInitiator: 'consumer', refundMinor: '0' };
const cancelledPaid = {
  ...CANCELLED,
  refundMinor: '677000',
  refundFeeMinor: '150000',
  refundTaxMinor: '27000',
  refundDepositMinor: '500000',
};
const REJECTED = { ...CORE, status: 'rejected', cancelInitiator: null, refundMinor: '0' };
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
  lots: [
    { creditId: THIRD, source: 'booking_payment', paymentId: OTHER, amountMinor: '600000' },
    { creditId: FOURTH, source: 'account_credit', paymentId: null, amountMinor: '77000' },
  ],
  totalReservedMinor: '677000',
  reservedOn: '2026-12-01',
};

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => schema.safeParse(v).success;

describe('OQ-128 / F1 bookings.booking.approved.v1 carries the confirmed charge facts', () => {
  it('OQ-128 / F1: the approved registry entry is the lifecycle plus the same optional charge facts as confirmed; I3 approved payloads parse unchanged', () => {
    expect(BOOKINGS_EVENT_SCHEMAS['bookings.booking.approved.v1']).toBe(BookingApprovedPayloadSchema);
    expect(BookingApprovedPayloadSchema.strict().parse(LIFE)).toEqual(LIFE);
    expect(BookingApprovedProducerPayloadSchema.parse(LIFE)).toEqual(LIFE);
    expect(BookingApprovedProducerPayloadSchema.parse(approvedPaid)).toEqual(approvedPaid);
    const confirmedKeys = Object.keys(BookingConfirmedPayloadSchema.shape).filter((k) => !(k in CORE));
    const approvedKeys = Object.keys(BookingApprovedPayloadSchema.shape).filter((k) => !(k in LIFE));
    expect(approvedKeys.sort()).toEqual(confirmedKeys.sort());
    expect(approvedKeys.sort()).toEqual([...CHARGE_KEYS].sort());
  });

  it('OQ-128 / F1: the approved charge facts carry the same refines as confirmed (paise, rate, option)', () => {
    for (const [k, bad] of [
      ['feeMinor', '01'],
      ['taxMinor', '1.5'],
      ['depositMinor', '-1'],
      ['roundOffMinor', '-0'],
      ['taxRateBp', 10_001],
      ['paymentOption', 'cheque'],
    ] as const) {
      expect(ok(BookingApprovedProducerPayloadSchema, { ...approvedPaid, [k]: bad }), `${k} ${bad}`).toBe(false);
      expect(ok(BookingConfirmedProducerPayloadSchema, { ...confirmedPaid, [k]: bad }), `${k} ${bad}`).toBe(false);
    }
  });
});

describe('OQ-128 / F2 a system cancellation or rejection names its code; the released initiator values stay', () => {
  it('OQ-128 / F2: cancelled.v1 keeps consumer, staff and property as initiators and refuses "system"', () => {
    for (const cancelInitiator of ['consumer', 'staff', 'property'])
      expect(ok(BookingCancelledProducerPayloadSchema, { ...CANCELLED, cancelInitiator }), cancelInitiator).toBe(true);
    expect(ok(BookingCancelledProducerPayloadSchema, { ...CANCELLED, cancelInitiator: 'system' })).toBe(false);
    expect(ok(BookingCancelledPayloadSchema, { ...CANCELLED, cancelInitiator: 'system' })).toBe(false);
  });

  it('OQ-217 / F2: a system cancellation (a reversed payment on a held or pending booking) has no initiator and the code payment_reversed', () => {
    const system = { ...CANCELLED, cancelInitiator: null, systemReason: 'payment_reversed' };
    expect(BookingCancelledProducerPayloadSchema.parse(system)).toEqual(system);
    expect(ok(BookingCancelledProducerPayloadSchema, { ...system, systemReason: 'not_decided_before_start' })).toBe(
      false,
    );
    expect(ok(BookingCancelledProducerPayloadSchema, { ...system, systemReason: 'free text' })).toBe(false);
  });

  it('OQ-217 / F2: the system code is present only when the system acted: with an initiator it is refused, and a cancellation with no initiator needs it', () => {
    expect(ok(BookingCancelledProducerPayloadSchema, { ...CANCELLED, systemReason: 'payment_reversed' })).toBe(false);
    expect(ok(BookingCancelledProducerPayloadSchema, { ...CANCELLED, cancelInitiator: null })).toBe(false);
    expect(ok(BookingCancelledProducerPayloadSchema, CANCELLED)).toBe(true);
  });

  it('OQ-222 / F2: rejected.v1 may carry the code not_decided_before_start (a pending paid booking undecided at its start); a staff rejection carries none', () => {
    expect(BOOKINGS_EVENT_SCHEMAS['bookings.booking.rejected.v1']).toBe(BookingRejectedPayloadSchema);
    expect(BookingRejectedPayloadSchema.strict().parse(REJECTED)).toEqual(REJECTED);
    const system = { ...REJECTED, systemReason: 'not_decided_before_start' };
    expect(BookingRejectedProducerPayloadSchema.parse(system)).toEqual(system);
    expect(BookingRejectedProducerPayloadSchema.parse(REJECTED)).toEqual(REJECTED);
    expect(ok(BookingRejectedProducerPayloadSchema, { ...system, systemReason: 'payment_reversed' })).toBe(false);
    expect(ok(BookingRejectedProducerPayloadSchema, { ...system, cancelInitiator: 'staff' })).toBe(false);
  });

  it('OQ-222 / F2: refund-due names the system code exactly when the system initiated it', () => {
    const system = { ...refundDue, status: 'rejected', initiator: 'system', systemReason: 'not_decided_before_start' };
    expect(BookingRefundDuePayloadSchema.parse(system)).toEqual(system);
    expect(ok(BookingRefundDuePayloadSchema, { ...system, systemReason: undefined })).toBe(false);
    expect(ok(BookingRefundDuePayloadSchema, { ...refundDue, systemReason: 'not_decided_before_start' })).toBe(false);
    expect(ok(BookingRefundDuePayloadSchema, refundDue)).toBe(true);
  });
});

describe('OQ-212 / F3 receivables.booking-credit.reserved.v1: one event per reservation decision', () => {
  it('OQ-212 / F3: a reservation lists its lots (id, source, payment where the source is a payment, paise) and the total', () => {
    expect(BookingCreditReservedPayloadSchema.parse(reserved)).toEqual(reserved);
    const single = { ...reserved, lots: [reserved.lots[0]], totalReservedMinor: '600000' };
    expect(BookingCreditReservedPayloadSchema.parse(single)).toEqual(single);
  });

  it('OQ-212 / F3: the total equals the sum of the lots (both sides)', () => {
    expect(ok(BookingCreditReservedPayloadSchema, reserved)).toBe(true);
    expect(ok(BookingCreditReservedPayloadSchema, { ...reserved, totalReservedMinor: '677001' })).toBe(false);
    expect(ok(BookingCreditReservedPayloadSchema, { ...reserved, totalReservedMinor: '600000' })).toBe(false);
  });

  it('OQ-212 / F3: at least one lot (both sides)', () => {
    expect(ok(BookingCreditReservedPayloadSchema, { ...reserved, lots: [], totalReservedMinor: '0' })).toBe(false);
    expect(
      ok(BookingCreditReservedPayloadSchema, { ...reserved, lots: [reserved.lots[1]], totalReservedMinor: '77000' }),
    ).toBe(true);
  });

  it('OQ-212 / F3: each lot appears once (both sides)', () => {
    const twice = { ...reserved, lots: [reserved.lots[1], reserved.lots[1]], totalReservedMinor: '154000' };
    expect(ok(BookingCreditReservedPayloadSchema, twice)).toBe(false);
  });

  it('OQ-212 / F3: a lot is strict and its paise canonical; the old flat shape is refused', () => {
    expect(
      ok(BookingCreditReservedPayloadSchema, {
        ...reserved,
        lots: [{ ...reserved.lots[0], reason: 'free text' }, reserved.lots[1]],
      }),
    ).toBe(false);
    const flat = {
      reservationId: ID,
      bookingId: OTHER,
      accountId: THIRD,
      source: 'booking_payment',
      paymentId: OTHER,
      creditId: THIRD,
      amountMinor: '677000',
      reservedOn: '2026-12-01',
    };
    expect(ok(BookingCreditReservedPayloadSchema, flat)).toBe(false);
  });
});

describe('OQ-210 / OQ-220 / F4 the credited event covers refunds and deposit releases, capped', () => {
  it('OQ-220 / F4: the credited event names its origin: a booking refund or a deposit release; nothing else', () => {
    for (const origin of ['booking_refund', 'deposit_release'])
      expect(ok(BookingRefundCreditedPayloadSchema, { ...credited, origin }), origin).toBe(true);
    expect(ok(BookingRefundCreditedPayloadSchema, { ...credited, origin: 'payment_overpayment' })).toBe(false);
    const { origin: _o, ...noOrigin } = credited;
    expect(ok(BookingRefundCreditedPayloadSchema, noOrigin)).toBe(false);
  });

  it('OQ-220 / F4: the credited paise never exceed the requested (both sides)', () => {
    const capped = { ...credited, origin: 'deposit_release', requestedMinor: '500000', creditedMinor: '300000' };
    expect(ok(BookingRefundCreditedPayloadSchema, capped)).toBe(true);
    expect(ok(BookingRefundCreditedPayloadSchema, { ...capped, creditedMinor: '500000' })).toBe(true);
    expect(ok(BookingRefundCreditedPayloadSchema, { ...capped, creditedMinor: '500001' })).toBe(false);
    // Compared as integers, never as strings ('99' > '100' as text).
    expect(ok(BookingRefundCreditedPayloadSchema, { ...capped, requestedMinor: '100', creditedMinor: '99' })).toBe(
      true,
    );
  });

  it('OQ-210 / F4: the part applied at once to the open invoice never exceeds the credited (both sides)', () => {
    expect(ok(BookingRefundCreditedPayloadSchema, { ...credited, appliedMinor: '588500' })).toBe(true);
    expect(ok(BookingRefundCreditedPayloadSchema, { ...credited, appliedMinor: '588501' })).toBe(false);
  });

  it('BKG-12 / F4: deposit.released.v1 carries the requested release, which a later cap may reduce in the credited event', () => {
    expect(DepositReleasedPayloadSchema.parse(released)).toEqual(released);
    expect(DepositReleasedPayloadSchema.description ?? '').toMatch(/requested/i);
    expect(BookingRefundCreditedPayloadSchema.description ?? '').toMatch(/net of reversals/i);
  });
});

describe('OQ-128 / F5 producers strict, consumers lenient', () => {
  const producerCases: [string, unknown][] = [
    [BOOKING_PAYMENT_UNPLACED_V1, unplaced],
    [BOOKING_REFUND_DUE_V1, refundDue],
    [DEPOSIT_RELEASED_V1, released],
    [BOOKING_REFUND_CREDITED_V1, credited],
    [BOOKING_CREDIT_RESERVED_V1, reserved],
    ['bookings.booking.confirmed.v1', confirmedPaid],
    ['bookings.booking.approved.v1', approvedPaid],
    ['bookings.booking.cancelled.v1', cancelledPaid],
    ['bookings.booking.rejected.v1', { ...REJECTED, systemReason: 'not_decided_before_start' }],
    // I6 slice 4 fix F12 (OQ-261, A7): the new payment-reversed type joins the map.
    [
      BOOKING_PAYMENT_REVERSED_V1,
      {
        bookingId: '0195f3a0-0000-7000-8000-000000000061',
        paymentId: '0195f3a0-0000-7000-8000-000000000062',
        amenityId: '0195f3a0-0000-7000-8000-000000000063',
        occurredAt: '2026-12-02T06:00:00.000Z',
      },
    ],
  ];

  it('OQ-128 / F5: the producer map covers the five new I6 types and the four widened I3 types, nothing else', () => {
    expect(Object.keys(PAID_BOOKING_PRODUCER_SCHEMAS).sort()).toEqual(producerCases.map(([t]) => t).sort());
    expect([...PAID_BOOKING_NEW_EVENT_TYPES].sort()).toEqual(
      [
        BOOKING_PAYMENT_UNPLACED_V1,
        BOOKING_REFUND_DUE_V1,
        DEPOSIT_RELEASED_V1,
        BOOKING_REFUND_CREDITED_V1,
        BOOKING_CREDIT_RESERVED_V1,
        BOOKING_PAYMENT_REVERSED_V1,
      ].sort(),
    );
  });

  it.each(producerCases)(
    'OQ-128 / F5: the %s producer parse accepts the payload and refuses an unknown key',
    (type, p) => {
      expect(parseProducerEventPayload(type, p).success).toBe(true);
      expect(() => assertProducerEventPayload(type, p)).not.toThrow();
      expect(parseProducerEventPayload(type, { ...(p as object), laterField: 'x' }).success).toBe(false);
      expect(() => assertProducerEventPayload(type, { ...(p as object), laterField: 'x' })).toThrow(type);
    },
  );

  it('OQ-128 / F5: a type outside the map has no producer schema here (the I3 producers keep their own path)', () => {
    expect(() => parseProducerEventPayload('bookings.booking.created.v1', CORE)).toThrow(/no producer schema/);
  });

  it('OQ-128 / F5: the producer error names the type and the field, never the value', () => {
    let message = '';
    try {
      assertProducerEventPayload(BOOKING_REFUND_DUE_V1, { ...refundDue, refundMinor: 'SYNTHETIC-SECRET' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(BOOKING_REFUND_DUE_V1);
    expect(message).toContain('refundMinor');
    expect(message).not.toContain('SYNTHETIC-SECRET');
  });

  it('OQ-128 / F5: the consumer registry stays lenient: each new bookings type ignores an unknown key and still checks every refine', () => {
    for (const [type, p, broken] of [
      [BOOKING_PAYMENT_UNPLACED_V1, unplaced, { ...unplaced, outcome: 'booking_not_found' }],
      [BOOKING_REFUND_DUE_V1, refundDue, { ...refundDue, refundMinor: '1' }],
      [DEPOSIT_RELEASED_V1, released, { ...released, deductedMinor: '1' }],
    ] as const) {
      const schema = BOOKINGS_EVENT_SCHEMAS[type]!;
      const parsed = schema.safeParse({ ...p, laterField: 'x' });
      expect(parsed.success, type).toBe(true);
      if (parsed.success) expect(parsed.data).toEqual(p);
      expect(schema.safeParse(broken).success, `${type} refine`).toBe(false);
    }
  });

  it('OQ-128 / F5: the lenient consumer parse of every new payload ignores an unknown key at any depth and still checks every refine', () => {
    const withLater = {
      ...reserved,
      laterField: 'x',
      lots: reserved.lots.map((l) => ({ ...l, laterLotField: 'y' })),
    };
    const parsed = parseEventPayloadLeniently(BookingCreditReservedPayloadSchema, withLater);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual(reserved);
    expect(
      parseEventPayloadLeniently(BookingCreditReservedPayloadSchema, { ...withLater, totalReservedMinor: '1' }).success,
    ).toBe(false);
    expect(
      parseEventPayloadLeniently(BookingRefundCreditedPayloadSchema, { ...credited, creditedMinor: '588501' }).success,
    ).toBe(false);
    for (const [schema, p] of [
      [BookingPaymentUnplacedPayloadSchema, unplaced],
      [BookingRefundDuePayloadSchema, refundDue],
      [DepositReleasedPayloadSchema, released],
      [BookingRefundCreditedPayloadSchema, credited],
    ] as const) {
      const r = parseEventPayloadLeniently(schema, { ...p, laterField: 'x' });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data).toEqual(p);
    }
  });

  it('OQ-128 / F5: the widened I3 registry entries stay plain lenient objects, so the I3 strict checks of emitted payloads still work', () => {
    for (const type of [
      'bookings.booking.confirmed.v1',
      'bookings.booking.approved.v1',
      'bookings.booking.cancelled.v1',
      'bookings.booking.rejected.v1',
    ]) {
      const schema = BOOKINGS_EVENT_SCHEMAS[type] as unknown as { strict?: unknown };
      expect(typeof schema.strict, type).toBe('function');
    }
    expect(BookingLifecyclePayloadSchema.parse(cancelledPaid)).toEqual({ ...CANCELLED, refundMinor: '677000' });
  });
});

describe('OQ-128 / F6 payload refines (one test per refine, both sides)', () => {
  it('AMN-04 / F6: the confirmed charge facts are all present or all absent', () => {
    expect(ok(BookingConfirmedProducerPayloadSchema, CORE)).toBe(true);
    expect(ok(BookingConfirmedProducerPayloadSchema, confirmedPaid)).toBe(true);
    for (const k of CHARGE_KEYS) {
      const { [k]: _drop, ...missing } = confirmedPaid as Record<string, unknown>;
      expect(ok(BookingConfirmedProducerPayloadSchema, missing), `without ${k}`).toBe(false);
      expect(ok(BookingConfirmedProducerPayloadSchema, { ...CORE, [k]: (CHARGE as Record<string, unknown>)[k] })).toBe(
        false,
      );
    }
  });

  it('AMN-04 / F1 / F6: the approved charge facts are all present or all absent', () => {
    expect(ok(BookingApprovedProducerPayloadSchema, LIFE)).toBe(true);
    const { feeMinor: _f, ...missing } = approvedPaid;
    expect(ok(BookingApprovedProducerPayloadSchema, missing)).toBe(false);
  });

  it('BR-BKG-05 / F6: the cancellation refund split is all present or all absent', () => {
    expect(ok(BookingCancelledProducerPayloadSchema, CANCELLED)).toBe(true);
    expect(ok(BookingCancelledProducerPayloadSchema, cancelledPaid)).toBe(true);
    const { refundTaxMinor: _t, ...missing } = cancelledPaid;
    expect(ok(BookingCancelledProducerPayloadSchema, missing)).toBe(false);
  });

  it('BR-BKG-05 / F6: the cancellation total equals fee + tax + deposit where the split is present', () => {
    expect(ok(BookingCancelledProducerPayloadSchema, cancelledPaid)).toBe(true);
    expect(ok(BookingCancelledProducerPayloadSchema, { ...cancelledPaid, refundMinor: '677001' })).toBe(false);
    expect(ok(BookingCancelledPayloadSchema, { ...cancelledPaid, refundMinor: '677001' })).toBe(true); // the lenient registry object
  });

  it('BR-BKG-05 / F6: the refund due equals fee + tax + deposit', () => {
    expect(ok(BookingRefundDuePayloadSchema, refundDue)).toBe(true);
    expect(ok(BookingRefundDuePayloadSchema, { ...refundDue, refundMinor: '588499' })).toBe(false);
    expect(
      ok(BookingRefundDuePayloadSchema, {
        ...refundDue,
        feeMinor: '9223372036854775807',
        taxMinor: '0',
        depositMinor: '0',
        refundMinor: '9223372036854775807',
      }),
    ).toBe(true);
  });

  it('BKG-12 / F6: the deposit held equals released + deducted', () => {
    expect(ok(DepositReleasedPayloadSchema, released)).toBe(true);
    expect(ok(DepositReleasedPayloadSchema, { ...released, deductedMinor: '100001' })).toBe(false);
  });

  it('BKG-12 / OQ-220 / F6: forfeited means released 0; released means deducted 0; partially released means both above 0', () => {
    const forfeited = { ...released, state: 'forfeited', releasedMinor: '0', deductedMinor: '500000' };
    expect(ok(DepositReleasedPayloadSchema, forfeited)).toBe(true);
    expect(ok(DepositReleasedPayloadSchema, { ...released, state: 'forfeited' })).toBe(false);
    const full = { ...released, state: 'released', releasedMinor: '500000', deductedMinor: '0' };
    expect(ok(DepositReleasedPayloadSchema, full)).toBe(true);
    expect(ok(DepositReleasedPayloadSchema, { ...released, state: 'released' })).toBe(false);
    expect(ok(DepositReleasedPayloadSchema, { ...full, state: 'partially_released' })).toBe(false);
    expect(ok(DepositReleasedPayloadSchema, { ...forfeited, state: 'partially_released' })).toBe(false);
  });

  it('OQ-212 / F6: a booking-payment lot names its payment and an account-credit lot names none', () => {
    type Lot = { creditId: string; source: string; paymentId: string | null; amountMinor: string };
    const [pay, cred] = reserved.lots as unknown as [Lot, Lot];
    const lots: [Lot, boolean][] = [
      [pay, true],
      [cred, true],
      [{ ...pay, paymentId: null }, false],
      [{ ...cred, paymentId: OTHER }, false],
    ];
    for (const [lot, good] of lots) {
      const payload = { ...reserved, lots: [lot], totalReservedMinor: lot.amountMinor };
      expect(ok(BookingCreditReservedPayloadSchema, payload), JSON.stringify(lot)).toBe(good);
    }
  });

  it('BR-BKG-03 / F6 / F7: booking_not_found is the only outcome without a booking status, amenity and member (both sides)', () => {
    const notFound = {
      ...unplaced,
      outcome: 'booking_not_found',
      bookingStatus: null,
      amenityId: null,
      memberId: null,
    };
    expect(ok(BookingPaymentUnplacedPayloadSchema, notFound)).toBe(true);
    expect(ok(BookingPaymentUnplacedPayloadSchema, { ...notFound, bookingStatus: 'expired' })).toBe(false);
    expect(ok(BookingPaymentUnplacedPayloadSchema, { ...notFound, amenityId: OTHER })).toBe(false);
    expect(ok(BookingPaymentUnplacedPayloadSchema, { ...unplaced, bookingStatus: null })).toBe(false);
    expect(ok(BookingPaymentUnplacedPayloadSchema, { ...unplaced, memberId: null })).toBe(false);
  });

  it('BR-MNY-06 / F6: a local date is a real calendar date (both sides, both receivables schemas)', () => {
    for (const [schema, p, key] of [
      [BookingRefundCreditedPayloadSchema, credited, 'creditedOn'],
      [BookingCreditReservedPayloadSchema, reserved, 'reservedOn'],
    ] as const) {
      for (const good of ['2026-12-31', '2028-02-29']) expect(ok(schema, { ...p, [key]: good }), good).toBe(true);
      for (const bad of ['2026-02-30', '2026-13-01', '2027-02-29', '2026-00-10', '2026-1-01'])
        expect(ok(schema, { ...p, [key]: bad }), `${key} ${bad}`).toBe(false);
    }
  });

  it('BR-MNY-01 / F6: a paise digit string is canonical: no leading zero except "0", at most 19 digits, at most 9223372036854775807', () => {
    for (const good of ['0', '1', '9223372036854775807'])
      expect(ok(BookingPaymentUnplacedPayloadSchema, { ...unplaced, amountMinor: good }), good).toBe(true);
    for (const bad of ['00', '01', '9223372036854775808', '10000000000000000000', '99999999999999999999'])
      expect(ok(BookingPaymentUnplacedPayloadSchema, { ...unplaced, amountMinor: bad }), bad).toBe(false);
  });

  it('BR-MNY-02 / F6: a round-off allows a leading minus but not "-0" or a leading zero', () => {
    for (const good of ['-1', '-49', '0', '50', '-9223372036854775808'])
      expect(ok(BookingConfirmedProducerPayloadSchema, { ...confirmedPaid, roundOffMinor: good }), good).toBe(true);
    for (const bad of ['-0', '-01', '01', '+1', '--1', '-', '-9223372036854775809'])
      expect(ok(BookingConfirmedProducerPayloadSchema, { ...confirmedPaid, roundOffMinor: bad }), bad).toBe(false);
  });

  it('BR-MNY-01 / F6: every paise key of the bookings payloads (new schemas and new additions) refuses a non-canonical value', () => {
    const cases = [
      [BookingPaymentUnplacedPayloadSchema, unplaced, ['amountMinor']],
      [BookingRefundDuePayloadSchema, refundDue, ['feeMinor', 'taxMinor', 'depositMinor', 'refundMinor']],
      [DepositReleasedPayloadSchema, released, ['heldMinor', 'releasedMinor', 'deductedMinor']],
      [BookingConfirmedProducerPayloadSchema, confirmedPaid, ['feeMinor', 'taxMinor', 'depositMinor']],
      [BookingApprovedProducerPayloadSchema, approvedPaid, ['feeMinor', 'taxMinor', 'depositMinor']],
      [
        BookingCancelledProducerPayloadSchema,
        cancelledPaid,
        ['refundFeeMinor', 'refundTaxMinor', 'refundDepositMinor'],
      ],
    ] as const;
    for (const [schema, p, keys] of cases)
      for (const k of keys)
        for (const bad of ['1.5', '-1', '01', '', 100])
          expect(ok(schema, { ...p, [k]: bad }), `${k} ${JSON.stringify(bad)}`).toBe(false);
  });
});

describe('BR-BKG-03 / F7 payment-unplaced outcome codes', () => {
  it('BR-BKG-03 / OQ-216 / F7: the outcome codes are exactly the decision table, including capacity_full, booking_not_found and not_final', () => {
    const codes = [
      'booking_not_found',
      'booking_closed',
      'slot_taken',
      'capacity_full',
      'start_passed',
      'amount_mismatch',
      'capture_review',
      'already_paid',
      'not_final',
    ];
    for (const outcome of codes) {
      const p =
        outcome === 'booking_not_found'
          ? { ...unplaced, outcome, bookingStatus: null, amenityId: null, memberId: null }
          : { ...unplaced, outcome };
      expect(ok(BookingPaymentUnplacedPayloadSchema, p), outcome).toBe(true);
    }
    expect(ok(BookingPaymentUnplacedPayloadSchema, { ...unplaced, outcome: 'other' })).toBe(false);
    expect(BookingPaymentUnplacedPayloadSchema.description ?? '').toMatch(/not_final[^.]*releases the reservation/i);
  });
});

describe('OQ-210 / F8 refund-due is the only money trigger of a cancellation refund', () => {
  it('OQ-210 / F8: the refund-due schema documents that it alone moves money for a cancellation refund, idempotent per booking', () => {
    const doc = BookingRefundDuePayloadSchema.description ?? '';
    expect(doc).toMatch(/only money trigger/i);
    expect(doc).toMatch(/idempotent per booking/i);
    expect(BookingCancelledPayloadSchema.description ?? '').toMatch(/never moves money/i);
  });

  it('OQ-128 / F1 / F8: the charge facts document that Receivables settles on confirmed or approved and that an approval never also emits confirmed', () => {
    const doc = BookingApprovedPayloadSchema.description ?? '';
    expect(doc).toMatch(/either event/i);
    expect(doc).toMatch(/never also emits[^.]*confirmed/i);
  });
});

describe('BR-MNY-01 / F9 every paise key of both receivables schemas', () => {
  it.each([
    ['credited.requestedMinor', BookingRefundCreditedPayloadSchema, credited, (v: unknown) => ({ requestedMinor: v })],
    ['credited.creditedMinor', BookingRefundCreditedPayloadSchema, credited, (v: unknown) => ({ creditedMinor: v })],
    ['credited.appliedMinor', BookingRefundCreditedPayloadSchema, credited, (v: unknown) => ({ appliedMinor: v })],
    [
      'reserved.totalReservedMinor',
      BookingCreditReservedPayloadSchema,
      reserved,
      (v: unknown) => ({ totalReservedMinor: v }),
    ],
    [
      'reserved.lots[].amountMinor',
      BookingCreditReservedPayloadSchema,
      reserved,
      (v: unknown) => ({ lots: [{ ...reserved.lots[0], amountMinor: v }, reserved.lots[1]] }),
    ],
  ] as const)('BR-MNY-01 / F9: %s refuses 1.5, -1, 01, the empty string and a number', (_k, schema, p, at) => {
    expect(ok(schema, p)).toBe(true);
    for (const bad of ['1.5', '-1', '01', '', 1])
      expect(ok(schema, { ...p, ...at(bad) }), JSON.stringify(bad)).toBe(false);
  });
});
