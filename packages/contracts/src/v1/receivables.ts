import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { paginated, VersionSchema } from './shared';

/**
 * Receivables contract, I4 slice 1: collecting entity (RWA-01, OQ-67, OQ-73), billing settings (BIL-04, ADM-04) and
 * number series (ADM-04, OQ-68, OQ-69). Numbers are display data only (ADR-0008): none of these bodies or paths takes a
 * document number. Bank details are accepted in full on write and returned masked (RWA-01).
 */

const LocalDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date YYYY-MM-DD')
  .openapi({ format: 'date', example: '2026-11-23' });

export const ReceivablesParams = z.object({ propertyId: UuidV7Schema });
export const CollectingEntityItemParams = ReceivablesParams.extend({ entityId: UuidV7Schema });
export const NumberSeriesItemParams = ReceivablesParams.extend({ seriesId: UuidV7Schema });

/** RWA-01: bank details on write. The account number is 6 to 18 digits; the IFSC has 0 as its fifth character. */
export const BankDetailsBody = z
  .object({
    accountHolderName: z.string().trim().min(1).max(120),
    accountNumber: z
      .string()
      .regex(/^\d{6,18}$/, 'must be 6 to 18 digits')
      .openapi({ description: 'Written once; never returned. Only the last four digits are shown.' }),
    ifsc: z
      .string()
      .regex(/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, 'must be an IFSC code')
      .openapi({ example: 'TEST0000001' }),
    bankName: z.string().trim().min(1).max(120),
  })
  .openapi('BankDetailsInput');

/** RWA-01: masked bank details on read. */
export const MaskedBankView = z
  .object({
    accountHolderName: z.string(),
    accountNumberMasked: z.string().openapi({ example: 'XXXXXXXX9012' }),
    ifsc: z.string(),
    bankName: z.string(),
  })
  .openapi('MaskedBankDetails');

const PrefixSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,4}$/, 'must be 1 to 4 letters, digits or hyphens')
  .openapi({
    description:
      'OQ-69: unique per tax registration and financial year within the tenant, across both series and counting prefixes that will be carried forward (OQ-84).',
  });

export const CreateCollectingEntityBody = z
  .object({
    legalName: z.string().trim().min(1).max(200),
    taxRegistration: z.string().trim().max(15).nullable().optional(),
    bank: BankDetailsBody,
    effectiveFrom: LocalDateSchema.optional().openapi({
      description:
        'Only for the first entity, not in the future. A change takes effect the next property-local day (OQ-67).',
    }),
    invoicePrefix: PrefixSchema.optional(),
    openingPrefix: PrefixSchema.optional(),
    replacesEntityId: UuidV7Schema.optional().openapi({
      description: 'OQ-86: required for a change once an entity exists: the collecting entity the change replaces.',
    }),
    replacesVersion: VersionSchema.optional().openapi({
      description: 'OQ-86: the version of the replaced entity as last read; a stale version is 409 VERSION_CONFLICT.',
    }),
  })
  .openapi('CreateCollectingEntity');

export const PatchCollectingEntityBody = z
  .object({
    version: VersionSchema,
    legalName: z.string().trim().min(1).max(200).optional(),
    taxRegistration: z.string().trim().max(15).nullable().optional(),
    bank: BankDetailsBody.optional(),
    effectiveFrom: LocalDateSchema.optional().openapi({ description: 'The first entity only, while unused.' }),
  })
  .openapi('PatchCollectingEntity');

export const VersionOnlyBody = z.object({ version: VersionSchema }).openapi('VersionedWriteBilling');

export const CollectingEntityView = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    legalName: z.string(),
    taxRegistration: z.string().nullable(),
    effectiveFrom: LocalDateSchema,
    effectiveTo: LocalDateSchema.nullable(),
    status: z.enum(['in_force', 'scheduled', 'ended', 'cancelled']),
    used: z.boolean().openapi({ description: 'True once a number has been issued; the entity cannot be edited.' }),
    bank: MaskedBankView,
    version: z.number().int(),
  })
  .openapi('CollectingEntity');

export const CollectingEntityList = paginated('CollectingEntityList', CollectingEntityView);

export const BillingCycleSchema = z.enum(['monthly', 'quarterly', 'half_yearly', 'yearly']);
export const RunModeSchema = z.enum(['wait_for_approval', 'auto_post']);

export const BillingSettingsFields = z.object({
  cycle: BillingCycleSchema,
  invoiceDay: z.number().int().min(1).max(28),
  dueOffsetDays: z.number().int().min(0).max(90),
  skipVacantUnits: z.boolean(),
  roundOffEnabled: z.boolean(),
  runMode: RunModeSchema,
  batchSize: z.number().int().min(1).max(1000),
  proRataEnabled: z.boolean(),
  parkingIncluded: z.boolean(),
  financialYearStartMonth: z.number().int().min(1).max(12),
  /** API-07 / R1: the lifetime of signed document links in seconds (a stored setting, 60 to 900; default 300). */
  signedLinkSeconds: z.number().int().min(60).max(900),
});

export const PatchBillingSettingsBody = BillingSettingsFields.partial()
  .extend({ version: VersionSchema })
  .openapi('PatchBillingSettings');

export const BillingSettingsView = BillingSettingsFields.extend({ version: z.number().int() }).openapi(
  'BillingSettings',
);

/**
 * PRK-09 / OQ-76 (I4 slice 9, additive): the parking charge of the property, one charge head and one rate (integer paise)
 * per allotted space per cycle. Null while nothing is configured. Read and changed under flag `prk.billing`.
 */
export const ParkingBillingView = z
  .object({
    chargeHeadId: UuidV7Schema.nullable(),
    rateMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    version: z.number().int(),
  })
  .openapi('ParkingBilling');

export const PatchParkingBillingBody = z
  .object({
    chargeHeadId: UuidV7Schema.nullable().optional(),
    rateMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    version: VersionSchema,
  })
  .openapi('PatchParkingBilling');

export const NumberSeriesView = z
  .object({
    id: UuidV7Schema,
    collectingEntityId: UuidV7Schema,
    series: z.enum(['invoice', 'opening']),
    financialYear: z
      .number()
      .int()
      .openapi({ description: 'Start year of the financial year, e.g. 2026 for 2026-27.' }),
    financialYearLabel: z.string().openapi({ example: '2026-27' }),
    prefix: z.string(),
    nextNumber: z.number().int(),
    used: z.boolean(),
    version: z.number().int(),
  })
  .openapi('NumberSeries');

export const NumberSeriesList = paginated('NumberSeriesList', NumberSeriesView);

/** OQ-84: opens the current or next financial year's series of one entity and kind (tenant administrator and accountant). */
export const CreateNumberSeriesBody = z
  .object({
    collectingEntityId: UuidV7Schema,
    series: z.enum(['invoice', 'opening']),
    financialYear: z.number().int().min(2000).max(2999).openapi({
      description:
        'Start year of the financial year to open: the current or the next property-local one, when it is not open yet.',
    }),
  })
  .openapi('CreateNumberSeries');

export const PatchNumberSeriesBody = z
  .object({
    version: VersionSchema,
    prefix: PrefixSchema.optional(),
    nextNumber: z.number().int().min(1).max(1000000).optional(),
  })
  .openapi('PatchNumberSeries');
