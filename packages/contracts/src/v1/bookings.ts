import { UuidV7Schema } from '../common';
import { z } from '../zod';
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
        'OQ-20 / OQ-213 (I6): the unit the consumer would book for; the quote then shows the usable credit of that unit account. Optional. A unit the consumer does not occupy today is 400 VALIDATION_FAILED on unitId. Staff quotes ignore it.',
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
    credit: QuoteCredit.nullable().optional().openapi({
      description:
        'OQ-213 (I6): consumers only, absent from staff quotes. Null for a free quote, when the quote names no unit in a property with units, or when Receivables does not let the consumer see the account now (not an active occupant of the unit, not an active member). The defaulter status of BR-BKG-06 is added with I6 slice 7.',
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
  })
  .openapi('CreateBooking');

export const BookingParams = AmenityParams.extend({ bookingId: UuidV7Schema });
export const MyBookingParams = z.object({ bookingId: UuidV7Schema });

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
});

/** Optimistic lifecycle write (BKG-07, BKG-11): the version the caller read (CLAUDE.md section 8). */
export const VersionBody = z.object({ version: VersionSchema }).openapi('VersionedWrite');
/** BKG-07: rejection needs a reason (400 when blank). */
export const RejectBody = z
  .object({ version: VersionSchema, reason: z.string().trim().min(1).max(300) })
  .openapi('RejectBooking');
/** BKG-08: a staff or property cancellation needs a reason; a consumer may leave it empty (the domain decides). */
export const CancelBody = z
  .object({ version: VersionSchema, reason: z.string().trim().max(300).nullable().optional() })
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
