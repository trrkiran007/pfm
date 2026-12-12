import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ReceivablesParams } from './receivables';
import { ListParamsSchema, ReadParamsSchema, VersionSchema, paginated } from './shared';

/**
 * Receivables contract, I5 slice 9 (Q-12: P1 behind feature flags; each route answers 404 FEATURE_DISABLED while its flag is off):
 * PAY-09 convenience fee (`pay.convenience_fee`, OQ-08), PAY-11 settlement report import and matching (`pay.settlement_import`,
 * OQ-99) and RCT-07 receipt re-print and re-send (`rct.duplicate_reprint`). Integer minor units (paise) with the currency
 * (BR-MNY-01); ids only in paths and keys (ADR-0008); synthetic examples only.
 */
const SAFE = Number.MAX_SAFE_INTEGER;
const NonNegative = z.number().int().min(0).max(SAFE);
const Signed = z.number().int().min(-SAFE).max(SAFE);
const LocalDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date YYYY-MM-DD')
  .openapi({ example: '2026-11-27' });

// ---------- PAY-09 convenience fee ----------

/** PAY-09: the online methods a fee can differ by (hosted checkout's UPI, cards, net banking and wallets, PAY-01). */
export const ConvenienceFeeMethodSchema = z
  .enum(['upi', 'card', 'netbanking', 'wallet'])
  .openapi('ConvenienceFeeMethod', { description: 'PAY-09: the online payment method the payer chose.' });

export const ConvenienceFeeRuleSchema = z
  .object({
    bearer: z.enum(['property', 'payer']).openapi({
      description: 'PAY-09: property absorbs the fee (the default: nothing is added); payer has it added to the order.',
    }),
    fixedMinor: NonNegative.openapi({ description: 'A fixed part in minor units (paise).' }),
    percentBp: z.number().int().min(0).max(10000).openapi({
      description:
        'A percentage of the chosen amount in basis points (150 = 1.5%), rounded half-up to the paisa (BR-MNY-02).',
    }),
  })
  .strict()
  .openapi('ConvenienceFeeRule');

const RulesShape = {
  upi: ConvenienceFeeRuleSchema,
  card: ConvenienceFeeRuleSchema,
  netbanking: ConvenienceFeeRuleSchema,
  wallet: ConvenienceFeeRuleSchema,
};

export const ConvenienceFeesView = z
  .object({
    rules: z.object(RulesShape).openapi({ description: 'One rule per online method.' }),
    version: VersionSchema.openapi({
      description:
        'The version shared with the payment and billing settings (one billing row per property): a stale one is 409 VERSION_CONFLICT; refetch both forms.',
    }),
  })
  .openapi('ConvenienceFees');

export const PatchConvenienceFeesBody = z
  .object({
    version: VersionSchema,
    rules: z
      .object({
        upi: ConvenienceFeeRuleSchema.optional(),
        card: ConvenienceFeeRuleSchema.optional(),
        netbanking: ConvenienceFeeRuleSchema.optional(),
        wallet: ConvenienceFeeRuleSchema.optional(),
      })
      .strict()
      .openapi({ description: 'The methods named are replaced whole; the others keep their rule.' }),
  })
  .strict()
  .openapi('PatchConvenienceFeesBody');

export const ConvenienceFeeReadQuery = ReadParamsSchema.strict().openapi('ConvenienceFeeReadQuery');

/** PAY-09 / API-04: what each method adds when the consumer pays one of their invoices, before any order. */
export const PayQuoteQuery = ReadParamsSchema.extend({
  propertyId: UuidV7Schema.optional().openapi({
    description: 'The property of the invoice; the active property of the session when omitted.',
  }),
  amountMinor: z.coerce.number().int().min(1).max(SAFE).optional().openapi({
    description: 'BR-PAY-01 / PAY-02: the amount to pay; omitted is the open amount of the invoice.',
  }),
  method: ConvenienceFeeMethodSchema.optional().openapi({ description: 'One method only; all four when omitted.' }),
})
  .strict()
  .openapi('PayQuoteQuery');

export const PayQuoteView = z
  .object({
    invoiceId: UuidV7Schema,
    amountMinor: NonNegative,
    currency: z.literal('INR'),
    methodRequired: z.boolean().openapi({
      description: 'True when some method passes its fee to the payer: an order then names its method.',
    }),
    methods: z.array(
      z.object({
        method: ConvenienceFeeMethodSchema,
        bearer: z.enum(['property', 'payer']),
        convenienceFeeMinor: NonNegative,
        orderAmountMinor: NonNegative.openapi({ description: 'OQ-08: the amount plus the payer-borne fee.' }),
      }),
    ),
  })
  .openapi('PayQuote');

/** PAY-09 / OQ-08: the fee line of an online payment, present only when the payer bore a fee. */
export const ConvenienceFeeLineSchema = z
  .object({
    method: ConvenienceFeeMethodSchema.nullable(),
    amountMinor: NonNegative,
  })
  .openapi('ConvenienceFeeLine', {
    description:
      'OQ-08: the convenience fee the payer bore, its own line: never allocated to an invoice, never advance.',
  });

/** PAY-09 / PAY-10 / OQ-08: the day's fee line beside the daily collection summary. */
export const DailyConvenienceFeesQuery = ReadParamsSchema.extend({
  date: LocalDateSchema.optional().openapi({
    description: 'BR-MNY-06: the property-local day; today in the property time zone when omitted.',
  }),
})
  .strict()
  .openapi('DailyConvenienceFeesQuery');

export const DailyConvenienceFeesView = z
  .object({
    propertyId: UuidV7Schema,
    date: LocalDateSchema,
    timezone: z.string(),
    currency: z.literal('INR'),
    convenienceFees: z.object({ count: z.number().int().min(0), amountMinor: NonNegative }).openapi({
      description: 'The fees payers bore on the online payments captured on the day; never inside collected.',
    }),
  })
  .openapi('DailyConvenienceFees');

// ---------- PAY-11 settlement import ----------

const SettlementKeySchema = z
  .string()
  .regex(
    /^receivables\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/settlements\/[0-9a-f-]{36}$/,
    'must be a key the settlement upload route issued',
  )
  .openapi({
    example:
      'receivables/0196f4e0-0000-7000-8000-000000000001/0196f4e0-0000-7000-8000-000000000002/settlements/0196f4e0-0000-7000-8000-0000000000f1',
  });

export const SettlementUploadView = z
  .object({
    key: SettlementKeySchema,
    url: z.string(),
    fields: z.record(z.string()),
    contentType: z.literal('text/csv'),
    maxBytes: z.number().int(),
    expiresAt: z.string().datetime(),
  })
  .openapi('SettlementUpload');

export const SettlementImportBody = z
  .object({
    uploadKey: SettlementKeySchema,
    collectingEntityId: UuidV7Schema.openapi({ description: 'PAY-08: the entity whose merchant account settled.' }),
    // I5 slice 9 fix (owner ruling R6): the period is settlement days, the property-local days the gateway settled on.
    periodFrom: LocalDateSchema.describe('R6: the first settlement day of the report (the day the gateway settled).'),
    periodTo: LocalDateSchema.describe(
      'R6: the last settlement day of the report, at most 31 property-local days after periodFrom, inclusive.',
    ),
  })
  .strict()
  .openapi('SettlementImportBody');

const OutcomeSchema = z
  .enum([
    'matched',
    'amount_mismatch',
    'unknown',
    'missing',
    'duplicate_line',
    'ignored',
    'awaiting_settlement',
    'non_payment_entry',
  ])
  .openapi('SettlementOutcome', {
    description:
      'matched: our captured payment with the same gross amount; amount_mismatch: ours with another amount; unknown: a payment line not ours; missing: ours that should have settled in the settlement days (captured up to the settlement lag before their end) and that no line names; duplicate_line: a second line of the same payment; ignored: a settlement or transfer total; awaiting_settlement: ours captured within the settlement lag before the end of the period, so it settles later (not flagged); non_payment_entry: a refund, adjustment, dispute or chargeback line (or another entry type), flagged for review. Every outcome but matched, ignored and awaiting_settlement is flagged and alerted. Clients tolerate values added later (OQ-121).',
  });

export const SettlementImportView = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    collectingEntityId: UuidV7Schema,
    periodFrom: LocalDateSchema,
    periodTo: LocalDateSchema,
    settlementLagDays: z.number().int().min(0).max(30).openapi({
      description: 'R6: the settlement lag (days from capture to settlement) the import was matched with.',
    }),
    lineCount: z.number().int().min(0),
    counts: z.object({
      matched: z.number().int().min(0),
      amount_mismatch: z.number().int().min(0),
      unknown: z.number().int().min(0),
      missing: z.number().int().min(0),
      duplicate_line: z.number().int().min(0),
      ignored: z.number().int().min(0),
      awaiting_settlement: z.number().int().min(0),
      non_payment_entry: z.number().int().min(0),
    }),
    flagged: z.number().int().min(0),
    importedBy: UuidV7Schema,
    importedAt: z.string().datetime(),
  })
  .openapi('SettlementImport');

export const SettlementImportList = paginated('SettlementImportList', SettlementImportView);

/** R6: the stored settlement lag of a property (days from capture to settlement, default 5, R9), at the shared settings version. */
export const SettlementLagView = z
  .object({
    settlementLagDays: z.number().int().min(0).max(30),
    version: VersionSchema.openapi({
      description:
        'The version shared with the payment and billing settings (one billing row per property): a stale one is 409 VERSION_CONFLICT.',
    }),
  })
  .openapi('SettlementLag');
export const PatchSettlementLagBody = z
  .object({ version: VersionSchema, settlementLagDays: z.number().int().min(0).max(30) })
  .strict()
  .openapi('PatchSettlementLagBody');
export const SettlementLagReadQuery = ReadParamsSchema.strict().openapi('SettlementLagReadQuery');
export const SettlementImportListQuery = ListParamsSchema.strict().openapi('SettlementImportListQuery');
export const SettlementImportParams = ReceivablesParams.extend({ importId: UuidV7Schema });
export const SettlementImportReadQuery = ReadParamsSchema.strict().openapi('SettlementImportReadQuery');

export const SettlementLineView = z
  .object({
    position: z.number().int().min(1),
    lineNo: z.number().int().min(1).nullable().openapi({ description: 'The row of the file; null for missing.' }),
    entryType: z.string().nullable(),
    gatewayPaymentId: z.string().nullable(),
    paymentId: UuidV7Schema.nullable(),
    outcome: OutcomeSchema,
    reportedMinor: Signed.nullable(),
    expectedMinor: NonNegative.nullable().openapi({
      description: 'Our order amount (amount plus any convenience fee, PAY-09).',
    }),
    feeMinor: Signed.nullable(),
    taxMinor: Signed.nullable(),
  })
  .openapi('SettlementLine');

export const SettlementLineList = paginated('SettlementLineList', SettlementLineView);
export const SettlementLineListQuery = ListParamsSchema.extend({ outcome: OutcomeSchema.optional() })
  .strict()
  .openapi('SettlementLineListQuery');

// ---------- RCT-07 duplicate copies ----------

export const ReceiptReprintParams = ReceivablesParams.extend({ receiptId: UuidV7Schema, reprintId: UuidV7Schema });

export const ReceiptReprintView = z
  .object({
    id: UuidV7Schema,
    receiptId: UuidV7Schema,
    kind: z.enum(['print', 'resend']),
    state: z.enum(['requested', 'rendered']),
    deliveryOutcome: z.enum(['sent', 'skipped_no_channel', 'no_recipient']).nullable().openapi({
      description:
        'RCT-07 re-send: `sent` means the copy was handed to Communications (a notice request written in the same transaction), not that a provider delivered it; Communications decides the channels and its delivery log shows the outcome (R25 m3). `skipped_no_channel` and `no_recipient` mean no request was written; null until rendered or for a print.',
    }),
    requestedAt: z.string().datetime(),
    renderedAt: z.string().datetime().nullable(),
    renderedReceiptVersion: z.number().int().min(1).nullable().openapi({
      description: 'C8: the receipt version the copy printed (its state then); null until rendered.',
    }),
  })
  .openapi('ReceiptReprint');

export const ReceiptReprintList = z
  .object({ items: z.array(ReceiptReprintView) })
  .openapi('ReceiptReprintList', { description: 'The copies of the receipt, newest first (at most 50).' });

export const ReceiptReprintReadQuery = ReadParamsSchema.strict().openapi('ReceiptReprintReadQuery');
/** RCT-07: the request carries nothing (an empty JSON object, or no body). */
export const ReceiptReprintBody = z.object({}).strict().openapi('ReceiptReprintBody');
