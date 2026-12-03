/**
 * C1 and C2 (I3 review): the documentation of the bookings and amenity operations, kept beside the route
 * definitions and read by them. Error codes are the stable codes of the bookings context and of the application
 * kernel (section 8). Examples are synthetic: UUIDs, dates and amounts that do not belong to any real property.
 */

const PROPERTY = '0196f3a0-1111-7aaa-8bbb-000000000001';
const AMENITY = '0196f3a1-7c2e-7d4b-8a11-5e0c9b7d2f01';
const BLACKOUT = '0196f3a2-7c2e-7d4b-8a11-5e0c9b7d2f03';
const PHOTO = '0196f3a3-7c2e-7d4b-8a11-5e0c9b7d2f04';
const BOOKING = '0196f3b0-2222-7ccc-8ddd-000000000002';
const UNIT = '0196f3d0-4444-7eee-8fff-000000000004';
const CHARGE_HEAD = '0196f3c0-5555-7aaa-8bbb-000000000005';
const TERMS = '4f1c2e9a7b3d5e6f8a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f';

const SLOT_A = { startsAt: '2026-12-07T04:30:00Z', endsAt: '2026-12-07T05:30:00Z' };
const SLOT_B = { startsAt: '2026-12-07T05:30:00Z', endsAt: '2026-12-07T06:30:00Z' };

const amenity = {
  id: AMENITY,
  name: 'Tennis Court',
  category: 'Sports court',
  description: 'Two floodlit clay courts.',
  locationText: 'Block B, ground level',
  capacity: 1,
  rulesText: 'Non-marking shoes only.',
  status: 'active',
  mode: 'exclusive',
  approvalMode: 'auto_confirm',
  slotMinutes: 60,
  bufferMinutes: 15,
  structureNodeId: null,
  photos: [],
  eligibility: {
    occupancyTypes: ['owner', 'tenant_occupant'],
    memberOnly: false,
    blockDefaulters: false,
    defaulterDays: 60,
    reservedPlanCodes: [],
  },
  limits: {
    advanceWindowDays: 30,
    minNoticeMinutes: 60,
    maxActivePerUnit: 2,
    maxActivePerMember: 2,
    maxHoursPerWeek: 6,
  },
  version: 3,
};

const weekdays = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens: '06:00', closes: '22:00' }));

const booking = {
  id: BOOKING,
  propertyId: PROPERTY,
  amenityId: AMENITY,
  unitId: UNIT,
  memberId: '0196f3c0-3333-7ddd-8eee-000000000003',
  startsAt: SLOT_A.startsAt,
  endsAt: SLOT_A.endsAt,
  headCount: 1,
  exclusive: true,
  status: 'confirmed',
  fee: '0',
  tax: '0',
  deposit: '0',
  refund: '0',
  currency: 'INR',
  termsHash: TERMS,
  createdByKind: 'consumer',
  decisionReason: null,
  cancelInitiator: null,
  cancelReason: null,
  version: 1,
  // I6 slice 3 (BKG-04, OQ-229): a free booking has no hold, option or charge.
  holdExpiresAt: null,
  paymentOption: null,
  roundOff: '0',
  total: '0',
  charge: null,
  // I6 slice 5 (BR-BKG-05): no refund recorded.
  refundSplit: null,
} as const;

/** I6 slice 3 (BKG-04, OQ-229, OQ-235): a consumer's held online booking with its charge snapshot (synthetic). */
const PAYMENT = '0196f3c0-8888-7aaa-8bbb-000000000008';
const heldBooking = {
  ...booking,
  endsAt: SLOT_B.endsAt,
  status: 'held',
  fee: '100000',
  tax: '18000',
  deposit: '100000',
  holdExpiresAt: '2026-12-01T04:40:00Z',
  paymentOption: 'online',
  roundOff: '-40',
  total: '217960',
  charge: {
    chargeHeadId: CHARGE_HEAD,
    taxRateBp: 1800,
    hsnSac: '999652',
    lineDescription: 'Amenity booking',
    collectingEntityId: '0196f3c0-6666-7aaa-8bbb-000000000006',
    roundOffEnabled: true,
    pricedOn: '2026-12-01',
  },
} as const;

const page = <T>(items: T[]) => ({ items, pageInfo: { nextCursor: null, hasNextPage: false } });
/** I6 slice 2 (BKG-02, OQ-208, OQ-213): a paid consumer quote: fee 1,000.00, GST 18% 180.00, deposit 1,000.00 untaxed. */
const ENTITY = '0196f3c0-6666-7aaa-8bbb-000000000006';
const ACCOUNT = '0196f3c0-7777-7aaa-8bbb-000000000007';
const quote = {
  amenityId: AMENITY,
  currency: 'INR',
  headCount: 1,
  fee: '100000',
  tax: '18000',
  deposit: '100000',
  total: '218000',
  roundOff: '0',
  requiresPayment: true,
  lines: [
    { code: 'fee', amount: '100000', description: 'Booking fee' },
    { code: 'tax', amount: '18000', description: 'Tax' },
    { code: 'deposit', amount: '100000', description: 'Refundable deposit' },
  ],
  slots: [SLOT_A, SLOT_B].map((s) => ({ ...s, rateKind: 'standard', amount: '50000' })),
  rulesText: 'Non-marking shoes only.',
  cancellationPolicy: [
    { hoursBefore: 24, refundPercent: 100 },
    { hoursBefore: 0, refundPercent: 0 },
  ],
  termsHash: TERMS,
  charge: {
    chargeHeadId: CHARGE_HEAD,
    taxRateBp: 1800,
    hsnSac: '999652',
    lineDescription: 'Amenity booking',
    collectingEntityId: ENTITY,
    roundOffEnabled: true,
  },
  termsVersion: 2,
  credit: { accountId: ACCOUNT, usable: '250000', coversTotal: true },
};
const policy = [
  { hoursBefore: 48, refundPercent: 100 },
  { hoursBefore: 24, refundPercent: 50 },
  { hoursBefore: 0, refundPercent: 0 },
];

/** Stable codes per operation and status (C1). Idempotent writes get the Idempotency-Key codes from the route. */
export const codes = {
  listAmenities: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
  },
  createAmenity: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
    422: ['DEFAULTER_BLOCK_NEEDS_BILLING'],
  },
  getAmenity: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  updateAmenity: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],

    422: ['DEFAULTER_BLOCK_NEEDS_BILLING'],
  },
  setAmenitySchedule: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
  },
  listAmenityBlackouts: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  createAmenityBlackout: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  deleteAmenityBlackout: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'], 409: ['INVALID_STATE'] },
  listBlackoutAffectedBookings: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
  },
  setAmenityPriceRules: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
    // I6 slice 1 (AMN-04, OQ-208): a paid rule (any basis but free) without a charge head.
    422: ['CHARGE_HEAD_REQUIRED'],
  },
  setAmenityCancellationPolicy: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
  },
  requestAmenityPhotoUpload: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  confirmAmenityPhoto: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
  },
  orderAmenityPhotos: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
  },
  getAmenityPhotoLink: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  getAmenityAvailability: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  quoteBooking: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED', 'NOT_ELIGIBLE'],
    404: ['NOT_FOUND'],
    // I6 slice 2 (OQ-208, OQ-232): Receivables cannot post the charge; the reason is the stable code of the detail.
    // Fix F9: a selection whose amounts exceed 9999999999 paise.
    422: ['SLOT_UNAVAILABLE', 'BOOKING_CHARGE_NOT_POSTABLE', 'BOOKING_AMOUNT_TOO_LARGE'],
    // Fix F6: Receivables' price does not match the quote (an internal invariant, alerted).
    500: ['BOOKING_CHARGE_INVARIANT'],
  },
  createBooking: {
    400: ['VALIDATION_FAILED', 'TERMS_NOT_ACCEPTED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED', 'NOT_ELIGIBLE'],
    404: ['NOT_FOUND'],
    // I6 slice 6 (BKG-06): a staff booking whose hold lapsed or whose money could not be placed, or an entity that changed.
    409: ['BOOKING_SLOT_TAKEN', 'TERMS_CHANGED', 'HOLD_EXPIRED', 'INVALID_STATE', 'COLLECTING_ENTITY_CHANGED'],
    422: [
      'SLOT_UNAVAILABLE',
      'OUTSIDE_BOOKING_WINDOW',
      'CAPACITY_EXCEEDED',
      'BOOKING_LIMIT_REACHED',
      'PAID_BOOKING_NOT_AVAILABLE',
      // I6 slice 2 (OQ-208): the charge is priced before the booking transaction; a refusal comes before any hold.
      'BOOKING_CHARGE_NOT_POSTABLE',
      // Fix F9: a selection whose amounts exceed 9999999999 paise.
      'BOOKING_AMOUNT_TOO_LARGE',
      // I6 slice 6 (BKG-06, OQ-214): an offline payment that would wait for an approval cannot pay a booking.
      'BOOKING_PAYMENT_NEEDS_APPROVAL',
      // I6 slice 7 (BR-BKG-06, OQ-219): the booking account is more than N days overdue (or its standing cannot be read).
      'BOOKING_DEFAULTER_BLOCKED',
    ],
    // Fix F6: Receivables' price does not match the quote (an internal invariant, alerted).
    500: ['BOOKING_CHARGE_INVARIANT'],
  },
  listBookings: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  getBooking: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  // I6 slice 3 (BKG-04, PAY-01, OQ-218, OQ-235): the payment order of a held booking.
  openBookingPaymentOrder: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    // I6 slice 3 fix: a convenience fee that changed since the quote (R17); the account the consumer cannot view now (R15).
    409: ['HOLD_EXPIRED', 'INVALID_STATE', 'COLLECTING_ENTITY_CHANGED', 'CONVENIENCE_FEE_CHANGED'],
    422: ['GATEWAY_NOT_CONFIGURED', 'NO_COLLECTING_ENTITY', 'BOOKING_ACCOUNT_NOT_VISIBLE'],
    429: ['RATE_LIMITED'],
    503: ['GATEWAY_UNAVAILABLE'],
  },
  // I6 slice 4 (OQ-213, OQ-236, R11): pay a held account-credit booking from the account's usable credit.
  payBookingFromCredit: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['HOLD_EXPIRED', 'INVALID_STATE', 'COLLECTING_ENTITY_CHANGED'],
    422: ['INSUFFICIENT_CREDIT', 'BOOKING_ACCOUNT_NOT_VISIBLE', 'NO_COLLECTING_ENTITY'],
  },
  // I6 slice 4 fix F13 (owner ruling R14, OQ-253): the guarded online <-> account_credit switch of a held booking.
  switchBookingPaymentOption: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['HOLD_EXPIRED', 'INVALID_STATE', 'VERSION_CONFLICT'],
    422: ['IDEMPOTENCY_KEY_REUSED'],
  },
  approveBooking: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
  },
  rejectBooking: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
  },
  cancelBooking: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
  },
  // I6 slice 5 (OQ-56, OQ-54).
  getBookingCancellationPreview: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['INVALID_STATE'],
  },
  checkInBooking: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
  },
  completeBooking: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
  },
  markBookingNoShow: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
  },
  closeAmenity: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
  },
  listMyBookings: { 400: ['VALIDATION_FAILED'], 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  getMyBooking: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  getBookingSettings: { 403: ['FORBIDDEN', 'MODULE_DISABLED'], 404: ['NOT_FOUND'] },
  updateBookingSettings: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND'],
    409: ['VERSION_CONFLICT'],
  },
  // I6 slice 8 (BKG-12, OQ-220, OQ-225).
  releaseBookingDeposit: {
    400: ['VALIDATION_FAILED'],
    403: ['FORBIDDEN', 'MODULE_DISABLED'],
    404: ['NOT_FOUND', 'FEATURE_DISABLED'],
    409: ['VERSION_CONFLICT', 'INVALID_STATE'],
    422: ['DEPOSIT_RELEASE_EXCEEDS_HELD', 'IDEMPOTENCY_KEY_REUSED'],
  },
} as const;

/** Media-type examples per operation (C2): `request` for the JSON body, `response` for the success body. */
export const examples = {
  listAmenities: { response: page([amenity]) },
  createAmenity: {
    request: {
      name: 'Tennis Court',
      category: 'Sports court',
      mode: 'exclusive',
      slotMinutes: 60,
      bufferMinutes: 15,
      rulesText: 'Non-marking shoes only.',
    },
    response: { ...amenity, version: 1 },
  },
  getAmenity: {
    response: {
      amenity,
      schedule: weekdays,
      pricing: {
        basis: 'per_slot',
        standard: '50000',
        deposit: '100000',
        weekend: '70000',
        peak: null,
        currency: 'INR',
        chargeHeadId: CHARGE_HEAD,
        chargeHeadUsable: true,
      },
      cancellationPolicy: policy,
    },
  },
  updateAmenity: { request: { version: 3, slotMinutes: 90 }, response: { ...amenity, slotMinutes: 90, version: 4 } },
  setAmenitySchedule: {
    request: { version: 3, windows: weekdays },
    response: { windows: weekdays, amenityVersion: 4 },
  },
  listAmenityBlackouts: {
    response: {
      items: [
        {
          id: BLACKOUT,
          startsAt: '2026-12-10T04:00:00Z',
          endsAt: '2026-12-10T05:00:00Z',
          reason: 'Resurfacing',
          closure: false,
        },
      ],
    },
  },
  createAmenityBlackout: {
    request: { startsAt: '2026-12-10T04:00:00Z', endsAt: '2026-12-10T05:00:00Z', reason: 'Resurfacing' },
    response: {
      id: BLACKOUT,
      startsAt: '2026-12-10T04:00:00Z',
      endsAt: '2026-12-10T05:00:00Z',
      reason: 'Resurfacing',
      closure: false,
    },
  },
  deleteAmenityBlackout: { response: { ok: true } },
  setAmenityPriceRules: {
    request: {
      version: 4,
      basis: 'per_slot',
      standard: '50000',
      deposit: '100000',
      weekend: '70000',
      peak: { weekdays: [1, 2, 3, 4, 5], from: '18:00', to: '22:00', amount: '80000' },
      chargeHeadId: CHARGE_HEAD,
    },
    response: {
      basis: 'per_slot',
      standard: '50000',
      deposit: '100000',
      weekend: '70000',
      peak: { weekdays: [1, 2, 3, 4, 5], from: '18:00', to: '22:00', amount: '80000' },
      currency: 'INR',
      chargeHeadId: CHARGE_HEAD,
      amenityVersion: 5,
    },
  },
  setAmenityCancellationPolicy: {
    request: { version: 5, tiers: policy },
    response: { tiers: policy, amenityVersion: 6 },
  },
  requestAmenityPhotoUpload: {
    request: { contentType: 'image/jpeg' },
    response: {
      photoId: PHOTO,
      key: `bookings/0196f3a0-0000-7000-8000-000000000009/${PROPERTY}/amenities/${AMENITY}/${PHOTO}`,
      url: 'https://storage.example.test/upload/amenity-photos',
      fields: { key: 'synthetic-object-key', 'Content-Type': 'image/jpeg' },
      expiresAt: '2026-12-01T04:10:00Z',
      maxBytes: 5242880,
    },
  },
  confirmAmenityPhoto: {
    request: { version: 3, contentType: 'image/jpeg' },
    response: { ...amenity, photos: [PHOTO], version: 4 },
  },
  orderAmenityPhotos: {
    request: { photos: [PHOTO], version: 4 },
    response: { ...amenity, photos: [PHOTO], version: 5 },
  },
  getAmenityPhotoLink: {
    response: {
      url: 'https://storage.example.test/download/amenity-photo?signature=synthetic',
      expiresAt: '2026-12-01T04:05:00Z',
    },
  },
  getAmenityAvailability: {
    response: {
      timezone: 'Asia/Kolkata',
      mode: 'exclusive',
      capacity: 1,
      slotMinutes: 60,
      bufferMinutes: 15,
      slots: [
        { ...SLOT_A, state: 'taken', reason: null, remainingCapacity: null },
        { ...SLOT_B, state: 'free', reason: null, remainingCapacity: null },
        {
          startsAt: '2026-12-01T04:30:00Z',
          endsAt: '2026-12-01T05:30:00Z',
          state: 'unavailable',
          reason: 'past',
          remainingCapacity: null,
        },
      ],
    },
  },
  quoteBooking: {
    request: { amenityId: AMENITY, startsAt: [SLOT_A.startsAt, SLOT_B.startsAt], headCount: 1 },
    response: quote,
  },
  createBooking: {
    request: {
      amenityId: AMENITY,
      startsAt: [SLOT_A.startsAt, SLOT_B.startsAt],
      headCount: 1,
      unitId: UNIT,
      acceptedTermsHash: TERMS,
      // I6 slice 3 (BKG-04): a consumer pays online; the paid selection is held.
      paymentOption: 'online',
    },
    response: heldBooking,
  },
  openBookingPaymentOrder: {
    // I6 slice 3 fix (R17): no convenience fee applies at launch (pay.convenience_fee off), so the body names nothing.
    request: {},
    response: {
      bookingId: BOOKING,
      paymentId: PAYMENT,
      state: 'initiated',
      amount: '217960',
      currency: 'INR',
      checkout: { provider: 'razorpay', keyId: 'rzp_test_SYNTHEXAMPLE1', orderId: 'order_SYNTHEXAMPLE0001' },
      holdExpiresAt: '2026-12-01T04:40:00Z',
      checkoutTimeoutSeconds: 360,
    },
  },
  // I6 slice 4 (OQ-213): the booking confirmed from account credit.
  payBookingFromCredit: {
    request: {},
    response: { ...heldBooking, status: 'confirmed', paymentOption: 'account_credit', holdExpiresAt: null, version: 2 },
  },
  // I6 slice 4 fix F13 (R14): a held online booking switched to account credit.
  switchBookingPaymentOption: {
    request: { paymentOption: 'account_credit', version: 1 },
    response: { ...heldBooking, paymentOption: 'account_credit', version: 2 },
  },
  listBookings: { response: page([booking]) },
  listBlackoutAffectedBookings: { response: page([booking]) },
  getBooking: { response: booking },
  approveBooking: { request: { version: 1 }, response: { ...booking, version: 2, decisionReason: null } },
  rejectBooking: {
    request: { version: 1, reason: 'Court booked for coaching' },
    response: { ...booking, status: 'rejected', decisionReason: 'Court booked for coaching', version: 2 },
  },
  // I6 slice 5 (BR-BKG-05, OQ-209): a paid booking cancelled in its 50% tier: half the fee and half its tax, the deposit in full.
  cancelBooking: {
    request: { version: 2, reason: 'Plans changed' },
    response: {
      ...heldBooking,
      status: 'cancelled',
      holdExpiresAt: null,
      refund: '159000',
      refundSplit: { fee: '50000', tax: '9000', deposit: '100000', roundOff: '0' },
      cancelInitiator: 'consumer',
      cancelReason: 'Plans changed',
      version: 3,
    },
  },
  // I6 slice 5 (OQ-56): the same booking's preview before the cancellation.
  getBookingCancellationPreview: {
    response: {
      bookingId: BOOKING,
      initiator: 'consumer',
      basis: 'tier',
      percent: 50,
      fee: '50000',
      tax: '9000',
      deposit: '100000',
      roundOff: '0',
      total: '159000',
      currency: 'INR',
      asOf: '2026-12-01T04:30:00Z',
    },
  },
  checkInBooking: { request: { version: 2 }, response: { ...booking, status: 'checked_in', version: 3 } },
  completeBooking: { request: { version: 3 }, response: { ...booking, status: 'completed', version: 4 } },
  markBookingNoShow: { request: { version: 2 }, response: { ...booking, status: 'no_show', version: 3 } },
  closeAmenity: {
    request: { startsAt: '2026-12-10T04:00:00Z', endsAt: '2026-12-10T08:00:00Z', reason: 'Resurfacing the courts' },
    response: {
      blackout: {
        id: BLACKOUT,
        startsAt: '2026-12-10T04:00:00Z',
        endsAt: '2026-12-10T08:00:00Z',
        reason: 'Resurfacing the courts',
        closure: true,
      },
      cancelledBookingIds: [BOOKING],
    },
  },
  listMyBookings: { response: page([booking]) },
  getMyBooking: { response: booking },
  getBookingSettings: { response: { reminderOffsetsHours: [24, 2], graceMinutes: 30, holdMinutes: 10, version: 0 } },
  updateBookingSettings: {
    request: { version: 0, reminderOffsetsHours: [24, 2] },
    response: { reminderOffsetsHours: [24, 2], graceMinutes: 30, holdMinutes: 10, version: 1 },
  },
  // I6 slice 8 (BKG-12): staff keep part of an ended paid booking's deposit, with a reason (synthetic values).
  releaseBookingDeposit: {
    request: { version: 3, released: '70000', reason: 'Broken chair' },
    response: {
      ...heldBooking,
      status: 'completed',
      holdExpiresAt: null,
      version: 3,
      depositRelease: {
        state: 'partially_released',
        held: '100000',
        released: '70000',
        deducted: '30000',
        decidedBy: 'staff',
        decidedAt: '2026-12-07T08:00:00Z',
        reason: 'Broken chair',
      },
    },
  },
} as const;
