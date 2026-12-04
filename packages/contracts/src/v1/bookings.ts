import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ConvenienceFeeMethodSchema } from './receivables-p1';
import { OccupancyTypeSchema } from './residency';
import { paginated, ReadParamsSchema, VersionSchema } from './shared';

/** m10: writes of the weekly hours, price rules and cancellation policy are optimistic on the amenity version. */
const AmenityVersionRead = z
  .number()
  .int()
  .openapi({ description: 'The amenity version after this write (m10).', example: 3 });

/**
 * Bookings contract (AMN-01..09, AMN-13, BKG-01/02, BKG-10/11). Money is an integer number of paise as a decimal
 * string (safe beyond 2^53). Times are ISO 8601 UTC; local calendar dates are YYYY-MM-DD in the property timezone.
 */

const HHMM = z
  .string()
  .regex(/^([01]\d|2[0-4]):[0-5]\d$/, 'use HH:MM (24:00 is the end of the day)')
  .openapi({ example: '06:30' });
const Paise = z
  .string()
  .regex(/^\d{1,10}$/, 'integer paise as a decimal string')
  .openapi({ example: '50000', description: 'Integer paise (BR-MNY-01).' });
/** BR-MNY-02 (I6 slice 2): a round-off line, positive or negative integer paise as a decimal string. */
const SignedPaise = z
  .string()
  .regex(/^-?\d{1,10}$/, 'integer paise as a decimal string, optionally negative')
  .openapi({ example: '-40', description: 'Integer paise, may be negative (BR-MNY-01, BR-MNY-02).' });
const LocalDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')
  .openapi({ example: '2026-12-07' });
const Instant = z.string().datetime({ offset: true }).openapi({ example: '2026-12-07T04:30:00Z' });

export const AmenityStatusSchema = z.enum(['active', 'under_maintenance', 'hidden']).openapi('AmenityStatus');
export const BookingModeSchema = z.enum(['exclusive', 'shared']).openapi('BookingMode');
export const ApprovalModeSchema = z.enum(['auto_confirm', 'staff_approval']).openapi('ApprovalMode');
export const PriceBasisSchema = z.enum(['free', 'per_slot', 'per_hour', 'per_head']).openapi('PriceBasis');
export const RateKindSchema = z.enum(['standard', 'peak', 'weekend']).openapi('RateKind');

export const AmenityParams = z.object({ propertyId: UuidV7Schema });
export const AmenityItemParams = AmenityParams.extend({ amenityId: UuidV7Schema });
export const BlackoutItemParams = AmenityItemParams.extend({ blackoutId: UuidV7Schema });
export const BookingSettingsParams = AmenityParams;

const EligibilityInput = z
  .object({
    occupancyTypes: z.array(OccupancyTypeSchema).min(1).max(4),
    memberOnly: z.boolean(),
    blockDefaulters: z.boolean(),
    defaulterDays: z.number().int().min(1).max(365),
    reservedPlanCodes: z.array(z.string().min(1).max(40)).max(10),
  })
  .partial()
  .openapi('AmenityEligibilityInput', {
    description: 'AMN-05. Membership plans are reserved (OQ-37): stored, not enforced in MVP.',
  });

const LimitsInput = z
  .object({
    advanceWindowDays: z.number().int().min(1).max(365),
    minNoticeMinutes: z.number().int().min(0).max(10080),
    maxActivePerUnit: z.number().int().min(1).max(100).nullable(),
    maxActivePerMember: z.number().int().min(1).max(100).nullable(),
    maxHoursPerWeek: z.number().int().min(1).max(168).nullable(),
  })
  .partial()
  .openapi('AmenityLimitsInput');

const AmenityFields = z
  .object({
    name: z.string().trim().min(1).max(120),
    category: z.string().trim().min(1).max(60),
    description: z.string().max(2000).nullish(),
    locationText: z.string().max(200).nullish(),
    mode: BookingModeSchema,
    capacity: z.number().int().min(1).max(500).optional(),
    rulesText: z.string().max(4000).nullish(),
    status: AmenityStatusSchema.optional(),
    approvalMode: ApprovalModeSchema.optional(),
    slotMinutes: z.number().int().min(15).max(1440).optional(),
    bufferMinutes: z.number().int().min(0).max(240).optional(),
    structureNodeId: UuidV7Schema.nullish(),
    eligibility: EligibilityInput.optional(),
    limits: LimitsInput.optional(),
  })
  .strict();

/** m13: photos are not part of the amenity body; they change only through the photo endpoints (strict: 400). */
export const CreateAmenityBody = AmenityFields.openapi('CreateAmenity');
export const PatchAmenityBody = AmenityFields.partial().extend({ version: VersionSchema }).openapi('PatchAmenity');

const Eligibility = z
  .object({
    occupancyTypes: z.array(OccupancyTypeSchema),
    memberOnly: z.boolean(),
    blockDefaulters: z.boolean(),
    defaulterDays: z.number().int(),
    reservedPlanCodes: z.array(z.string()),
  })
  .openapi('AmenityEligibility');

const Limits = z
  .object({
    advanceWindowDays: z.number().int(),
    minNoticeMinutes: z.number().int(),
    maxActivePerUnit: z.number().int().nullable(),
    maxActivePerMember: z.number().int().nullable(),
    maxHoursPerWeek: z.number().int().nullable(),
  })
  .openapi('AmenityLimits');

export const AmenitySchema = z
  .object({
    id: UuidV7Schema,
    name: z.string(),
    category: z.string(),
    description: z.string().nullable(),
    locationText: z.string().nullable(),
    capacity: z.number().int(),
    rulesText: z.string().nullable(),
    status: AmenityStatusSchema,
    mode: BookingModeSchema,
    approvalMode: ApprovalModeSchema,
    slotMinutes: z.number().int(),
    bufferMinutes: z.number().int(),
    structureNodeId: UuidV7Schema.nullable(),
    photos: z.array(UuidV7Schema),
    eligibility: Eligibility,
    limits: Limits,
    version: z.number().int(),
  })
  .openapi('Amenity');
export const AmenityPage = paginated('AmenityPage', AmenitySchema);

export const AmenityListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
  status: AmenityStatusSchema.optional(),
  structureNodeId: UuidV7Schema.optional().openapi({
    description: 'AMN-13: amenities under this structure node (flag amn.structure_link).',
  }),
  fields: z.string().max(500).optional(),
  include: z.string().max(200).optional(),
});

const Window = z.object({ weekday: z.number().int().min(1).max(7), opens: HHMM, closes: HHMM });
export const ScheduleBody = z
  .object({ version: VersionSchema, windows: z.array(Window).max(42) })
  .openapi('AmenitySchedule', {
    description: 'm10: `version` is the amenity version the caller read (409 VERSION_CONFLICT when stale).',
  });
export const ScheduleResponse = z
  .object({ windows: z.array(Window), amenityVersion: AmenityVersionRead })
  .openapi('AmenityScheduleView');

const Blackout = z
  .object({ id: UuidV7Schema, startsAt: Instant, endsAt: Instant, reason: z.string(), closure: z.boolean() })
  .openapi('AmenityBlackout');
export const BlackoutBody = z
  .object({ startsAt: Instant, endsAt: Instant, reason: z.string().trim().min(1).max(300) })
  .openapi('CreateAmenityBlackout');
export const BlackoutList = z.object({ items: z.array(Blackout) }).openapi('AmenityBlackouts');
export { Blackout as BlackoutSchema };

const PeakBody = z
  .object({
    weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    from: HHMM,
    to: HHMM,
    amount: Paise,
  })
  .openapi('PeakRate');
export const PriceRulesBody = z
  .object({
    version: VersionSchema,
    basis: PriceBasisSchema,
    standard: Paise,
    deposit: Paise.optional(),
    weekend: Paise.nullish(),
    peak: PeakBody.nullish(),
    chargeHeadId: UuidV7Schema.nullish().openapi({
      description:
        'AMN-04 / OQ-208 (I6): the receivables charge head the fee is taxed under; a live head of this property (any other id is 400 VALIDATION_FAILED on chargeHeadId). Not allowed on a free rule. Optional (additive): absent keeps the stored head of a paid rule (a free rule keeps none); null clears it. A paid rule left without a head is 422 CHARGE_HEAD_REQUIRED.',
    }),
  })
  .openapi('AmenityPriceRules');
export const PriceRulesView = z
  .object({
    basis: PriceBasisSchema,
    standard: Paise,
    deposit: Paise,
    weekend: Paise.nullable(),
    peak: z.object({ weekdays: z.array(z.number().int()), from: HHMM, to: HHMM, amount: Paise }).nullable(),
    currency: z.string(),
    chargeHeadId: UuidV7Schema.nullable().openapi({
      description:
        'AMN-04 / OQ-208 (I6): the receivables charge head of the fee, or null (a free rule, or a rule set before I6).',
    }),
  })
  .openapi('AmenityPriceRulesView');
/** m10: the saved rules and the amenity version after the write. */
export const PriceRulesWriteView = PriceRulesView.extend({ amenityVersion: AmenityVersionRead }).openapi(
  'AmenityPriceRulesWriteView',
);

const Tier = z.object({
  hoursBefore: z.number().int().min(0).max(8760),
  refundPercent: z.number().int().min(0).max(100),
});
export const CancellationPolicyBody = z
  .object({ version: VersionSchema, tiers: z.array(Tier).min(1).max(10) })
  .openapi('CancellationPolicy');
export const CancellationPolicyView = z.object({ tiers: z.array(Tier) }).openapi('CancellationPolicyView');
export const CancellationPolicyWriteView = z
  .object({ tiers: z.array(Tier), amenityVersion: AmenityVersionRead })
  .openapi('CancellationPolicyWriteView');

/** I6 slice 2 (OQ-228): the amenity detail's pricing, with whether the paid rule's charge head is usable now. */
export const AmenityPricingView = z
  .object({
    // A plain object (not an extension of AmenityPriceRulesView), so the document carries no allOf and the change stays
    // additive under oasdiff.
    ...PriceRulesView.shape,
    chargeHeadUsable: z.boolean().nullable().openapi({
      description:
        'OQ-228 (I6): true when the paid rule names a live charge head of this property now; false when it names none or one that was edited away or deleted (the amenity cannot be quoted: 422 BOOKING_CHARGE_NOT_POSTABLE, charge_head_unusable); null for a free rule. It says only that the head is live: it does not say the amenity can be quoted (a quote may still be refused for the collecting entity, the tax registration, the amount or a disabled billing module).',
    }),
  })
  .openapi('AmenityPricingView');

export const AmenityDetailSchema = z
  .object({
    amenity: AmenitySchema,
    schedule: z.array(Window),
    pricing: AmenityPricingView,
    cancellationPolicy: z.array(Tier),
  })
  .openapi('AmenityDetail');

export const AvailabilityQuery = z.object({ from: LocalDate, to: LocalDate });
const SlotState = z.enum(['free', 'taken', 'unavailable']).openapi('SlotState');
const UnavailableReason = z
  .enum(['past', 'too_soon', 'outside_window', 'blackout', 'maintenance', 'not_bookable'])
  .openapi('UnavailableReason');
export const AvailabilityResponse = z
  .object({
    timezone: z.string(),
    mode: BookingModeSchema,
    capacity: z.number().int(),
    slotMinutes: z.number().int(),
    bufferMinutes: z.number().int(),
    slots: z.array(
      z.object({
        startsAt: Instant,
        endsAt: Instant,
        state: SlotState,
        reason: UnavailableReason.nullable(),
        remainingCapacity: z.number().int().nullable(),
      }),
    ),
  })
  .openapi('AvailabilityView');

export const QuoteBody = z
  .object({
    amenityId: UuidV7Schema,
    startsAt: z.array(Instant).min(1).max(48),
    headCount: z.number().int().min(1).max(500).default(1),
    unitId: UuidV7Schema.nullish().openapi({
      description:
        'OQ-20 / OQ-213 (I6): the unit the consumer would book for; the quote then shows the usable credit of that unit account. Optional. A unit the consumer does not occupy today is 400 VALIDATION_FAILED on unitId. Staff quotes use it only for the defaulter status (BR-BKG-06, I6 slice 7).',
    }),
    memberId: UuidV7Schema.nullish().openapi({
      description:
        "BR-BKG-06 / OQ-20 (I6 slice 7; description corrected by OQ-307): staff only, optional: the member the booking would be for, whose account the defaulter status of a staff quote is read for: with `unitId` the unit account (the member must occupy the unit on the first slot's day, else 400 on unitId), alone in a property without units the member's own account (not a member of the property: 400 on memberId). A staff quote without memberId reads no account, so `defaulter` is null while creation still checks the block: send it to see the status staff will meet. Ignored for consumers.",
    }),
  })
  .openapi('BookingQuoteRequest');

/** API-08: the quote's read parameters (`fields` trims the top-level fields; `include` names nothing yet, unknown names are ignored). */
export const QuoteQuery = ReadParamsSchema.openapi('BookingQuoteQuery');

/** OQ-229 (I6 slice 2): the charge facts of a paid quote, as the hold will snapshot them and the terms hash covers them. */
const QuoteCharge = z
  .object({
    chargeHeadId: UuidV7Schema.nullable().openapi({
      description: 'The charge head of the fee; null for a deposit alone.',
    }),
    taxRateBp: z
      .number()
      .int()
      .min(0)
      .max(10000)
      .openapi({ description: "The head's rate in basis points (0 without a fee)." }),
    hsnSac: z.string().nullable(),
    lineDescription: z
      .string()
      .nullable()
      .openapi({ description: 'The fee line description an invoice from the head carries.' }),
    collectingEntityId: UuidV7Schema.openapi({
      description: 'The collecting entity in force on the day of the request (OQ-230).',
    }),
    roundOffEnabled: z.boolean(),
  })
  .openapi('BookingQuoteCharge');

/** OQ-213 (I6 slice 2): the usable advance credit of the account a consumer's booking would be made against. */
const QuoteCredit = z
  .object({
    accountId: UuidV7Schema.nullable().openapi({ description: 'The account; null while it has had no posting.' }),
    usable: Paise,
    coversTotal: z.boolean().openapi({ description: 'True when the usable credit covers the whole total.' }),
  })
  .openapi('BookingQuoteCredit');

/** PAY-09 / OQ-246 (I6 slice 3 fix, R17): what each online method adds to paying the booking total (the I5 fee rules). */
const QuoteConvenienceFees = z
  .object({
    methodRequired: z.boolean().openapi({
      description:
        'True when some method passes its fee to the payer: the payment order then names its method and fee.',
    }),
    methods: z.array(
      z.object({
        method: ConvenienceFeeMethodSchema,
        bearer: z.enum(['property', 'payer']),
        convenienceFee: Paise.openapi({
          description: 'Integer paise: the fee the payer bears with this method (0 when absorbed).',
        }),
        amountPayable: Paise.openapi({ description: 'Integer paise: the booking total plus the fee (OQ-08).' }),
      }),
    ),
  })
  .openapi('BookingQuoteConvenienceFees');

/**
 * Fix F6 (OQ-219): the staff override reason, counted as the domain and the 0092 column count it: 1 to 300 code points after
 * trimming. The raw value is kept (the domain trims it), so that one rule decides and the transport never disagrees with it.
 */
const OVERRIDE_REASON_MAX = 300;
const OverrideReasonSchema = z.string().refine((s) => {
  const n = [...s.trim()].length;
  return n >= 1 && n <= OVERRIDE_REASON_MAX;
}, `must be 1 to ${OVERRIDE_REASON_MAX} characters after trimming`);

/** BR-BKG-06 / AMN-05 (I6 slice 7): the defaulter status of the booking account on the property day (days only, ADR-0008). */
const QuoteDefaulter = z
  .object({
    blocked: z.boolean().openapi({
      description:
        "True when the account is more than the amenity's defaulterDays overdue (or its standing could not be read): a consumer booking is refused 422 BOOKING_DEFAULTER_BLOCKED; staff may book with defaulterOverrideReason.",
    }),
    daysOverdue: z.number().int().min(0).nullable().openapi({
      description:
        'Days since the due date of the oldest overdue invoice (BR-BIL-06, property-local); 0 when nothing is overdue; null when the standing could not be read.',
    }),
    reason: z.enum(['overdue', 'unavailable']).optional().openapi({
      description:
        'Fix F7 (I6 slice 7): present only while blocked: `overdue` when the account is more than defaulterDays overdue, `unavailable` when its standing could not be read in time (an outage, never debt).',
    }),
  })
  .openapi('BookingQuoteDefaulter', { example: { blocked: true, daysOverdue: 12, reason: 'overdue' } });

export const QuoteResponse = z
  .object({
    amenityId: UuidV7Schema,
    currency: z.string(),
    headCount: z.number().int(),
    fee: Paise,
    tax: Paise,
    deposit: Paise,
    total: Paise.openapi({
      description:
        'Integer paise (BR-MNY-01). BKG-02 (I6): the sum of `lines` plus `roundOff` (fee, tax and deposit, then the signed round-off). At most 9999999999.',
    }),
    roundOff: SignedPaise.openapi({
      description:
        'BR-MNY-02 (I6): the round-off Receivables priced, its own untaxed amount (0 when the property has round-off off); included in total. Not one of `lines`.',
    }),
    requiresPayment: z.boolean(),
    lines: z.array(z.object({ code: z.enum(['fee', 'tax', 'deposit']), amount: Paise, description: z.string() })),
    slots: z.array(z.object({ startsAt: Instant, endsAt: Instant, rateKind: RateKindSchema, amount: Paise })),
    rulesText: z.string().nullable(),
    cancellationPolicy: z.array(Tier),
    termsHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .openapi({ description: 'BKG-02: echo it back when booking (TERMS_CHANGED on mismatch).' }),
    charge: QuoteCharge.nullable().openapi({
      description:
        'BKG-02 / OQ-208 (I6): the charge Receivables priced for a paid quote (tax per line half-up, round-off, entity); null for a free quote.',
    }),
    termsVersion: z.number().int().min(1).max(2).openapi({
      description:
        'BKG-02 (I6): 2 when the terms hash covers the charge facts (fee, tax rate, tax, round-off setting and amount, deposit, total, charge head, HSN/SAC, the line description the invoice will carry, entity); 1 for a free quote (the I3 terms).',
    }),
    convenienceFees: QuoteConvenienceFees.optional().openapi({
      description:
        "PAY-09 / OQ-246 (I6 slice 3 fix, owner ruling R17): consumers only, present only while a convenience fee applies (the tenant flag `pay.convenience_fee`, off at launch, and the property passing some method's fee to the payer); absent otherwise. Per online method the fee and the amount payable (the booking total plus the fee); `methodRequired` says the payment order must name its method and the fee shown. The fee is gross, outside the booking charge, snapshot, invoice and terms.",
    }),
    credit: QuoteCredit.nullable().optional().openapi({
      description:
        'OQ-213 (I6): consumers only, absent from staff quotes. Null for a free quote, when the quote names no unit in a property with units, or when Receivables does not let the consumer see the account now (not an active occupant of the unit, not an active member). The defaulter status of BR-BKG-06 is `defaulter`.',
    }),
    defaulter: QuoteDefaulter.nullable().optional().openapi({
      description:
        'BR-BKG-06 / AMN-05 (I6 slice 7): present only while the amenity blocks defaulters, for consumers and staff: the status of the booking account on the property day (days only: no amounts, no invoice numbers). Null when no account is named (a staff quote naming neither unit nor member). Absent while the block is off.',
    }),
  })
  .openapi('BookingQuote');

export const BookingSettingsBody = z
  .object({
    reminderOffsetsHours: z.array(z.number().int().min(1).max(168)).max(10).optional(),
    graceMinutes: z.number().int().min(0).max(1440).optional(),
    holdMinutes: z.number().int().min(1).max(60).optional(),
    version: z.number().int().min(0),
  })
  .openapi('PatchBookingSettings');
export const BookingSettingsView = z
  .object({
    reminderOffsetsHours: z.array(z.number().int()),
    graceMinutes: z.number().int(),
    holdMinutes: z.number().int(),
    version: z.number().int(),
  })
  .openapi('BookingSettings');

// ---------------- Booking core (BKG-03, BKG-05, BKG-06, BKG-09) ----------------

export const BookingStatusSchema = z
  .enum([
    'held',
    'pending_approval',
    'confirmed',
    'checked_in',
    'completed',
    'no_show',
    'cancelled',
    'rejected',
    'expired',
  ])
  .openapi('BookingStatus');

/** I6 (BKG-04, OQ-213, OQ-214, OQ-215): how a paid booking is paid. */
export const PaymentOptionSchema = z
  .enum(['online', 'offline', 'account_credit', 'add_to_invoice'])
  .openapi('BookingPaymentOption');

/**
 * I6 slice 6 (BKG-06, OQ-214): the money staff took offline for a member's paid booking: the mode (never a cheque), the amount
 * (the booking total in integer paise: no part payment), the property-local day it was received (not in the future; back-dated
 * beyond the property's window, or front-desk cash above its limit, needs an approval and is refused) and an optional reference
 * and bank. The payment is recorded with its receipt; no instrument photo is taken here.
 */
export const BookingOfflinePaymentSchema = z
  .object({
    mode: z.enum(['cash', 'bank_transfer', 'upi', 'demand_draft']),
    amount: Paise.openapi({ description: 'The booking total in integer paise (no part payment).' }),
    receivedOn: LocalDate.openapi({ description: 'The property-local day the money was received.' }),
    reference: z.string().trim().min(1).max(100).nullish().openapi({ example: 'UTR-SYNTH-0601' }),
    bankName: z.string().trim().min(1).max(100).nullish().openapi({ example: 'Synthetic Test Bank' }),
  })
  .strict()
  .openapi('BookingOfflinePayment');

/** BKG-03 / BKG-06: `acceptedTermsHash` is the termsHash of the quote the booker saw (BKG-02). */
export const CreateBookingBody = z
  .object({
    amenityId: UuidV7Schema,
    startsAt: z.array(Instant).min(1).max(48),
    headCount: z.number().int().min(1).max(500).default(1),
    unitId: UuidV7Schema.nullish().openapi({
      description: 'Required in a property with units; an occupancy of the member.',
    }),
    memberId: UuidV7Schema.nullish().openapi({
      description: 'Staff only (BKG-06): the member the booking is made for.',
    }),
    acceptedTermsHash: z.string().max(64).nullish().openapi({
      description:
        'BKG-02: the termsHash of the quote. Missing is 400 TERMS_NOT_ACCEPTED; a changed one is 409 TERMS_CHANGED.',
    }),
    paymentOption: PaymentOptionSchema.nullish().openapi({
      description:
        'BKG-04 (I6 slice 3): how a paid selection is paid. A consumer naming `online` gets a hold (status held, holdExpiresAt) and then opens its payment order; `account_credit` (slice 4) is held and paid from credit. I6 slice 6 (BKG-06): staff naming `offline` (with `offline`) or `add_to_invoice` book for the member and the booking is confirmed (or pending approval) in the request. Absent or null, a consumer naming `offline` or `add_to_invoice`, and staff naming `online` or `account_credit`, are 422 PAID_BOOKING_NOT_AVAILABLE. A free selection naming any option is 400 VALIDATION_FAILED on paymentOption.',
    }),
    offline: BookingOfflinePaymentSchema.nullish().openapi({
      description:
        'I6 slice 6 (BKG-06, OQ-214): required when staff name `offline`, refused with any other option (400 on offline).',
    }),
    defaulterOverrideReason: OverrideReasonSchema.nullish().openapi({
      description:
        "BR-BKG-06 / OQ-219 (I6 slice 7): staff only: why the booking is made over the amenity's defaulter block (1 to 300 characters after trimming, counted in code points as the domain and the database count them, fix F6). Stored on the booking and audited only when the block applied; ignored otherwise. A consumer naming it is 403 FORBIDDEN.",
      example: 'Dues settled at the desk today',
    }),
  })
  .openapi('CreateBooking');

export const BookingParams = AmenityParams.extend({ bookingId: UuidV7Schema });
/** API-08 (I6 slice 3): the read parameters of one booking (`fields` trims top-level fields; `include` names nothing yet). */
export const BookingReadQuery = ReadParamsSchema.openapi('BookingReadQuery');

/** OQ-229 / OQ-235 (I6 slice 3): the charge snapshot of a paid booking, fixed at hold; the booking invoice posts from it. */
const BookingCharge = z
  .object({
    chargeHeadId: UuidV7Schema.nullable().openapi({
      description: 'The charge head of the fee; null for a deposit alone.',
    }),
    taxRateBp: z.number().int().min(0).max(10000),
    hsnSac: z.string().nullable(),
    lineDescription: z.string().nullable(),
    collectingEntityId: UuidV7Schema.openapi({
      description:
        'The collecting entity the charge was priced under; the payment order is refused when it changed (OQ-235).',
    }),
    roundOffEnabled: z.boolean(),
    pricedOn: LocalDate.nullable().openapi({
      description: 'The property-local day the charge was priced on (OQ-230).',
    }),
  })
  .openapi('BookingCharge');
export const MyBookingParams = z.object({ bookingId: UuidV7Schema });

/**
 * BR-BKG-05 / OQ-209 (I6 slice 5): the parts of a refund in integer paise; their sum is the refund. OQ-268 (fix pass): `roundOff`
 * is the signed round-off a full-basis refund returns (0 for a tier refund).
 */
const BookingRefundSplit = z
  .object({
    fee: Paise,
    tax: Paise,
    deposit: Paise,
    roundOff: SignedPaise.openapi({
      description:
        'OQ-268: the signed round-off a full-basis refund returns (property, closure, rejection); 0 for a tier refund.',
    }),
  })
  .strict()
  .openapi('BookingRefundSplit');

/**
 * OQ-56 / OQ-54 (I6 slice 5): the cancellation preview's query: staff may ask for a property-initiated cancellation (100%,
 * OQ-54); a consumer may not (403). API-08 `fields` and `include` as on every read.
 */
export const CancellationPreviewQuery = ReadParamsSchema.extend({
  propertyInitiated: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true')
    .openapi({ description: 'OQ-54: staff only; `true` previews a cancellation initiated by the property (100%).' }),
}).openapi('BookingCancellationPreviewQuery');

/**
 * OQ-56 / BR-BKG-05 / OQ-209 (I6 slice 5): what cancelling the booking now (`asOf`, the server clock) would refund, from the same
 * rule the cancellation records: who would cancel, the basis (`unpaid` for a held booking, `tier` for the stored tiers, `full`
 * for 100%), the percent applied to the fee and to its tax, and the parts in integer paise with their total.
 */
export const CancellationPreviewSchema = z
  .object({
    bookingId: UuidV7Schema,
    initiator: z.enum(['consumer', 'staff', 'property']),
    basis: z.enum(['unpaid', 'tier', 'full']),
    percent: z.number().int().min(0).max(100),
    fee: Paise,
    tax: Paise,
    deposit: Paise,
    roundOff: SignedPaise.openapi({
      description:
        'OQ-268: the signed round-off a full-basis refund returns (a property cancellation, a booking pending approval); 0 for a tier refund.',
    }),
    total: Paise.openapi({
      description: 'fee + tax + deposit + roundOff (a tier refund never returns the round-off).',
    }),
    currency: z.literal('INR'),
    asOf: Instant,
  })
  .openapi('BookingCancellationPreview');

/** I6 slice 6 (BKG-06, API-08, ADR-0008): the Receivables ids of a paid booking where known (never document numbers). */
export const BookingPaymentRefsSchema = z
  .object({
    offlinePaymentId: UuidV7Schema.nullable().openapi({
      description: 'The staff offline payment of the booking (BKG-06); null otherwise.',
    }),
    receiptId: UuidV7Schema.nullable().openapi({ description: 'The receipt of that offline payment; null otherwise.' }),
    invoiceId: UuidV7Schema.nullable().openapi({
      description: 'The booking invoice once Receivables posted it (at confirmation); null before.',
    }),
  })
  .openapi('BookingPaymentRefs');

/**
 * BKG-12 / OQ-220 / OQ-225 (I6 slice 8): the deposit of a booking that took one. `held` until staff decide after the end (or,
 * with `bkg.deposit_release` off, the system releases it in full); then `released`, `partially_released` or `forfeited` with the
 * amounts and who decided. `refunded` for a cancelled or rejected booking (the refund returned it), `not_taken` for a hold that
 * never received money. The deduction reason is on staff reads only (never on the member's own reads).
 */
export const BookingDepositSchema = z
  .object({
    state: z.enum(['held', 'released', 'partially_released', 'forfeited', 'refunded', 'not_taken']),
    held: Paise.openapi({ description: 'Integer paise: the deposit of the charge snapshot.' }),
    released: Paise.nullable().openapi({
      description: 'Integer paise given back as account credit; null before a decision.',
    }),
    deducted: Paise.nullable().openapi({
      description: 'Integer paise kept (held - released); null before a decision.',
    }),
    decidedBy: z.enum(['staff', 'system']).nullable(),
    decidedAt: Instant.nullable(),
    reason: z.string().nullable().optional().openapi({
      description: "Staff reads only: the reason for a deduction (null when none); never on the member's own reads.",
    }),
  })
  .openapi('BookingDeposit');

/**
 * I6 slice 10 fix (R38 / OQ-309, BKG-12): the deposit as the booking answer carries it: the slice 8 BookingDeposit and, on the
 * staff single read only, who decides it (additive; BookingDeposit itself is unchanged).
 */
export const BookingDepositReadSchema = z
  .object({
    ...BookingDepositSchema.shape,
    mode: z.enum(['manual', 'automatic']).optional().openapi({
      description:
        "R38 / OQ-309 (I6 slice 10 fix): the staff single read only: `manual` while the tenant flag `bkg.deposit_release` is on (staff decide the deposit after the booking), `automatic` while it is off (the system releases it in full after the end, OQ-220). Never on the member's own reads.",
    }),
  })
  .openapi('BookingDepositRead');

export const BookingSchema = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    amenityId: UuidV7Schema,
    unitId: UuidV7Schema.nullable(),
    memberId: UuidV7Schema,
    startsAt: Instant,
    endsAt: Instant,
    headCount: z.number().int(),
    exclusive: z.boolean(),
    status: BookingStatusSchema,
    fee: Paise,
    tax: Paise,
    deposit: Paise,
    refund: Paise,
    currency: z.string(),
    termsHash: z.string(),
    createdByKind: z.enum(['consumer', 'staff']),
    decisionReason: z.string().nullable(),
    cancelInitiator: z.enum(['consumer', 'staff', 'property']).nullable(),
    cancelReason: z.string().nullable(),
    version: z.number().int(),
    holdExpiresAt: Instant.nullable().openapi({
      description:
        'BKG-04 (I6 slice 3): when a held booking lapses (the property hold minutes from its creation); null when not held. A lapsed hold frees its slot at once, before the sweep marks it expired.',
    }),
    paymentOption: PaymentOptionSchema.nullable().openapi({
      description: 'How a paid booking is paid; null when free.',
    }),
    roundOff: SignedPaise.openapi({ description: 'BR-MNY-02: the signed round-off of the charge (0 when free).' }),
    total: Paise.openapi({ description: 'Integer paise: fee + tax + deposit + round-off.' }),
    charge: BookingCharge.nullable().openapi({
      description: 'OQ-229 (I6 slice 3): the charge snapshot of a paid booking; null for a free booking.',
    }),
    refundSplit: BookingRefundSplit.nullable().openapi({
      description:
        'BR-BKG-05 / OQ-209 (I6 slice 5): the refund a cancellation or rejection of a paid booking recorded, split into fee, tax and deposit (their sum is `refund`); null for a free booking and before any refund. The credit given for it is shown by Receivables (capped at what the booking invoice received, OQ-210).',
    }),
    duplicateReference: z
      .object({ paymentIds: z.array(UuidV7Schema) })
      .optional()
      .openapi({
        description:
          'I6 slice 6 fix (BKG-06, OQ-125): on a staff offline booking creation only, when the non-cash reference matches other payments of the property that were not rejected (their ids). A warning: the booking and its payment are recorded all the same.',
        example: { paymentIds: ['0196f3c0-5555-7aaa-8bbb-000000000071'] },
      }),
    paymentRefs: BookingPaymentRefsSchema.optional().openapi({
      description:
        'I6 slice 6 (BKG-06, API-08): on the reads and the creation of a paid booking, the Receivables ids where known (offline payment, its receipt, the booking invoice); absent for a free booking.',
    }),
    defaulterOverrideReason: z.string().optional().openapi({
      description:
        "BR-BKG-06 / OQ-219 (I6 slice 7): staff reads only: the reason staff gave to book over the defaulter block; absent otherwise and never on the member's own reads.",
    }),
    depositRelease: BookingDepositReadSchema.nullable().optional().openapi({
      description:
        'BKG-12 (I6 slice 8): the deposit of a booking that took one (`deposit` above 0): its state (held; refunded with a cancellation or rejection; not taken; released, partially released or forfeited once decided), the amounts held, released and deducted, and who decided and when. The same on every read and on the answers of approve, reject, cancel, check-in, complete, no-show and the deposit release (OQ-297); the deduction reason is on staff answers only. Absent for a booking without a deposit.',
    }),
    paymentDecision: z.enum(['pending', 'placed', 'unplaced']).optional().openapi({
      description:
        'R37 / OQ-308 / BR-BKG-03 (I6 slice 10 fix): on the single reads of a paid booking (`/me/bookings/{bookingId}` and the staff read), what became of the money that arrived for it: `pending` (none has arrived and been decided yet), `placed` (it confirmed the booking or sent it to approval) or `unplaced` (the slot was gone or the booking closed: the money stays as account credit). No amounts. Absent for a free booking and on other answers.',
    }),
  })
  .openapi('Booking');
export const BookingPage = paginated('BookingPage', BookingSchema);

export const BookingListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
  amenityId: UuidV7Schema.optional(),
  memberId: UuidV7Schema.optional(),
  status: BookingStatusSchema.optional(),
  from: LocalDate.optional().openapi({ description: 'Property-local start date, inclusive.' }),
  to: LocalDate.optional().openapi({ description: 'Property-local start date, inclusive.' }),
  fields: z.string().max(500).optional(),
  include: z.string().max(200).optional(),
});

/** OQ-53: cursor page of the bookings a blackout affects (staff). Same paging rules as BookingListQuery (API-08). */
export const AffectedBookingsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
  fields: z.string().max(500).optional(),
  include: z.string().max(200).optional(),
});

export const MyBookingsQuery = z.object({
  when: z.enum(['upcoming', 'past']).default('upcoming'),
  propertyId: UuidV7Schema.optional().openapi({ description: 'Defaults to the active property of the token.' }),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
  // API-08 (I6 slice 3): `fields` trims each booking's top-level fields; `include` names nothing yet.
  fields: z.string().max(500).optional(),
  include: z.string().max(200).optional(),
});
/** API-08 (I6 slice 3): one of the consumer's bookings: the property (defaults to the active one) and the read parameters. */
export const MyBookingQuery = MyBookingsQuery.pick({ propertyId: true, fields: true, include: true });

/**
 * BKG-04 / PAY-01 / OQ-218 (I6 slice 3): the payment order of a held booking: hosted checkout data only (BR-PAY-09), the
 * amount (the snapshot total), the hold expiry and the client checkout timeout (the remaining hold).
 */
export const BookingPaymentOrderSchema = z
  .object({
    bookingId: UuidV7Schema,
    paymentId: UuidV7Schema.openapi({
      description: 'The payment of the order; the checkout return page reads it at GET /me/payments/{paymentId}.',
    }),
    state: z.enum(['initiated', 'success', 'failed']).openapi({
      description: 'The payment as Receivables holds it; only a verified gateway capture makes it success (PAY-03).',
    }),
    amount: Paise.openapi({ description: 'Integer paise: the booking total of the charge snapshot.' }),
    currency: z.literal('INR'),
    checkout: z.object({
      provider: z.literal('razorpay'),
      keyId: z.string().openapi({ description: "The public key id of the collecting entity's gateway account." }),
      orderId: z.string().openapi({ description: 'The gateway order id hosted checkout opens.' }),
    }),
    holdExpiresAt: Instant,
    checkoutTimeoutSeconds: z.number().int().min(0).max(3600).openapi({
      description:
        'OQ-218: close hosted checkout after this many seconds: the hold remaining when this answer was given (a replay of the same key answers it again for that moment), never below 0. At 0 the client must not open checkout; it should time out from holdExpiresAt rather than from this count. A capture after the hold expired follows BR-BKG-03.',
    }),
    convenienceFee: z.object({ method: ConvenienceFeeMethodSchema.nullable(), amount: Paise }).optional().openapi({
      description:
        'PAY-09 / OQ-08 (R17): present only when the payer bears a convenience fee: the fee as its own line, gross, never allocated or advance and outside the booking charge.',
    }),
    orderAmount: Paise.optional().openapi({
      description:
        'OQ-08: present with convenienceFee: the order amount at the gateway (the booking total plus the fee).',
    }),
    checkoutRestriction: z
      .object({ method: ConvenienceFeeMethodSchema })
      .optional()
      .openapi({ description: 'C1: present with convenienceFee: hosted checkout offers only this method.' }),
  })
  .openapi('BookingPaymentOrder');

/**
 * PAY-09 / OQ-246 (I6 slice 3 fix, R17): the online method the consumer chose and the convenience fee the booking quote showed
 * for it. Both optional; needed only while a fee applies (the quote's `methodRequired`), ignored while `pay.convenience_fee` is off.
 */
export const OpenBookingPaymentOrderBody = z
  .object({
    method: ConvenienceFeeMethodSchema.optional(),
    convenienceFee: Paise.optional().openapi({
      description:
        'Integer paise: the fee the quote showed for the method; a different fee now is 409 CONVENIENCE_FEE_CHANGED.',
    }),
  })
  .strict()
  .openapi('OpenBookingPaymentOrder');

/** I6 slice 4 (OQ-213): pay from credit takes no input: the booking's snapshot total is reserved from the account's credit. */
export const PayBookingFromCreditBody = z.object({}).strict().openapi('PayBookingFromCredit');

/** I6 slice 4 fix F13 (owner ruling R14, OQ-253): the option a held booking switches to, and the version the caller read. */
export const SwitchBookingPaymentOptionBody = z
  .object({ paymentOption: z.enum(['online', 'account_credit']), version: VersionSchema })
  .strict()
  .openapi('SwitchBookingPaymentOption');

/** Optimistic lifecycle write (BKG-07, BKG-11): the version the caller read (CLAUDE.md section 8). */
export const VersionBody = z.object({ version: VersionSchema }).openapi('VersionedWrite');
/** BKG-07: rejection needs a reason (400 when blank). */
export const RejectBody = z
  .object({ version: VersionSchema, reason: z.string().trim().min(1).max(300) })
  .openapi('RejectBooking');
/**
 * BKG-12 / OQ-220 (I6 slice 8): staff's deposit decision after the booking ended: the version read, the amount released (integer
 * paise, at most the deposit held; 0 forfeits it) and, for any deduction, the reason (1 to 300 characters after trimming).
 */
/**
 * I6 slice 8 fix F14 (ct m1, as slice 7 F6): the deduction reason, counted as the domain and the 0108 column count it: 1 to 300
 * code points after trimming. Trimmed here (the domain trims too), so the transport never disagrees with the one rule.
 */
const DEPOSIT_REASON_MAX = 300;
const DepositReasonSchema = z
  .string()
  .trim()
  .refine((s) => {
    const n = [...s].length;
    return n >= 1 && n <= DEPOSIT_REASON_MAX;
  }, `must be 1 to ${DEPOSIT_REASON_MAX} characters after trimming`);
export const DepositReleaseBody = z
  .object({
    version: VersionSchema,
    released: Paise.openapi({ description: 'Integer paise given back as account credit; 0 forfeits the deposit.' }),
    reason: DepositReasonSchema.nullable().optional().openapi({
      description:
        'Required (1 to 300 characters after trimming, counted as code points) when less than the deposit is released; when sent it must hold 1 to 300; never shown to the member.',
    }),
  })
  .strict()
  .openapi('ReleaseBookingDeposit');
/** BKG-08: a staff or property cancellation needs a reason; a consumer may leave it empty (the domain decides). */
export const CancelBody = z
  .object({
    version: VersionSchema,
    reason: z.string().trim().max(300).nullable().optional(),
    // OQ-54 (I6 slice 5): staff only; the property's cancellation refunds 100% and needs a reason.
    propertyInitiated: z.boolean().optional().openapi({
      description:
        'OQ-54: staff mark the cancellation as initiated by the property (100% refund; reason required). A consumer sending true is 403 FORBIDDEN.',
    }),
  })
  .openapi('CancelBooking');
/** AMN-09: a maintenance closure of a period (start in the future, end after start). */
export const ClosureBody = z
  .object({ startsAt: Instant, endsAt: Instant, reason: z.string().trim().min(1).max(300) })
  .openapi('AmenityClosure');
export const ClosureView = z
  .object({
    blackout: z.object({
      id: UuidV7Schema,
      startsAt: Instant,
      endsAt: Instant,
      reason: z.string(),
      closure: z.literal(true),
    }),
    cancelledBookingIds: z.array(UuidV7Schema),
  })
  .openapi('AmenityClosureView');

// ---------------- Amenity photos (AMN-01, API-07) ----------------

/** AMN-01: photo formats accepted for amenity photos (the signed upload enforces the type and size). */
export const PHOTO_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
const PhotoContentType = z.enum(PHOTO_CONTENT_TYPES).openapi('PhotoContentType');

export const PhotoItemParams = AmenityItemParams.extend({ photoId: UuidV7Schema });
export const PhotoUploadBody = z.object({ contentType: PhotoContentType }).openapi('PhotoUploadRequest');
export const PhotoUploadView = z
  .object({
    photoId: UuidV7Schema,
    key: z.string(),
    url: z.string(),
    fields: z.record(z.string()),
    expiresAt: z.string(),
    maxBytes: z.number().int(),
  })
  .openapi('PhotoUpload', {
    description:
      'API-07: POST the file as multipart form-data to `url` with `fields`, then confirm the photo with its id.',
  });
/** Confirms an uploaded object: the version the caller read and the content type it uploaded (checked against the store). */
export const PhotoConfirmBody = z
  .object({ version: VersionSchema, contentType: PhotoContentType })
  .openapi('ConfirmAmenityPhoto');
/** Reorders or removes attached photos: the full new list, a subset of the attached photos, in display order. */
export const PhotoOrderBody = z
  .object({ photos: z.array(UuidV7Schema).max(10), version: VersionSchema })
  .openapi('OrderAmenityPhotos');
export const PhotoLinkView = z
  .object({ url: z.string(), expiresAt: z.string() })
  .openapi('PhotoDownloadLink', { description: 'API-07: a short-lived signed download link.' });
