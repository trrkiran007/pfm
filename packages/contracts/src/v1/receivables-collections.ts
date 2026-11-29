import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { PaymentDaySchema } from './receivables-payments';
import { ReadParamsSchema } from './shared';

/**
 * Receivables contract, I5 slice 7 (PAY-10, OQ-99; BR-MNY-01, BR-MNY-06; ADR-0011, ADR-0015 E; fix pass OQ-167 to OQ-173): the
 * daily collection summary of a property, for cash handover. Integer minor units with the currency (paise; negative only for
 * reversed amounts); the day is property-local. Payments are counted on the day their receipt was issued (the posting day; a
 * cheque when received, shown again as subject to realisation); reversals and bounces are separate negative lines on the
 * day they posted; payments waiting for confirmation at the day's end are shown apart and never counted. Collectors are
 * named by user id and staff display name only; no payer, unit or document number. Contract-tester M3: every amount is a
 * safe integer with the sign its description states.
 */
const SAFE = Number.MAX_SAFE_INTEGER;
const Minor = z.number().int().min(-SAFE).max(SAFE);
const NonNegative = z.number().int().min(0).max(SAFE);
const NonPositive = z.number().int().min(-SAFE).max(0);
const ModeSchema = z
  .enum(['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online'])
  .openapi({ description: 'PAY-10: the payment mode; online is every hosted-checkout method.' });

/** PAY-10: the day (today in the property time zone when omitted, BR-MNY-06), and the read parameters (API-08). */
export const DailyCollectionsQuery = ReadParamsSchema.extend({
  date: PaymentDaySchema.optional().openapi({
    description: 'BR-MNY-06: the property-local day, YYYY-MM-DD; today in the property time zone when omitted.',
  }),
})
  .strict()
  .openapi('DailyCollectionsQuery');

const AmountView = z
  .object({ count: z.number().int().min(0), amountMinor: NonNegative })
  .openapi('CollectionAmount', { description: 'A count and a non-negative amount in minor units.' });
const NegativeAmountView = z
  .object({ count: z.number().int().min(0), amountMinor: NonPositive })
  .openapi('CollectionNegativeAmount', {
    description: 'A count and a non-positive amount in minor units (reversals).',
  });

const CollectorView = z
  .object({
    kind: z.enum(['staff', 'gateway', 'unattributed']).openapi({
      description:
        'staff: the staff member who recorded the payment; gateway: an online payment (no user); unattributed: an offline payment with no recorder on record.',
    }),
    userId: UuidV7Schema.nullable(),
    displayName: z
      .string()
      .nullable()
      .openapi({ description: 'The staff display name from identity (RCT-03); null when none is known or not staff.' }),
  })
  .openapi('Collector');

const figures = {
  collected: AmountView.openapi({ description: 'Payments whose receipt was issued on the day (non-negative).' }),
  subjectToRealisation: AmountView.openapi({
    description:
      'OQ-167: the cheques inside collected, received on the day (their provisional receipt, "Subject to Realisation"); a part of collected, never added to it. The received day keeps them whatever follows; a bounce is a negative line of its own day. Left out when the summary is compared with the ledger (a cheque reaches the ledger at received only with credit on receipt on, else at clearance).',
  }),
  reversed: NegativeAmountView.openapi({
    description:
      'Reversals and bounces that posted on the day (non-positive amount; the day is the stored posting day, OQ-173; the original day is never changed).',
  }),
  netMinor: Minor.openapi({ description: 'collected + reversed (may be negative); pending is never part of it.' }),
  pending: AmountView.openapi({
    description:
      'OQ-169: payments waiting for confirmation at the end of the day (BR-PAY-06, BR-PAY-07), recorded that day or before and not yet confirmed or rejected by then: shown apart, never counted.',
  }),
};

export const DailyCollectionsView = z
  .object({
    propertyId: UuidV7Schema,
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .openapi({ format: 'date', example: '2026-11-27', description: 'The property-local day, YYYY-MM-DD.' }),
    timezone: z.string().openapi({ example: 'Asia/Kolkata' }),
    currency: z.literal('INR'),
    totals: z.object(figures).openapi('CollectionFigures'),
    byMode: z
      .array(z.object({ mode: ModeSchema, ...figures }))
      .openapi({ description: 'Every mode, in a fixed order, zero when nothing happened.' }),
    byCollector: z.array(z.object({ collector: CollectorView, ...figures })).openapi({
      description: 'Collectors with anything on the day: staff by user id, then unattributed, then the gateway.',
    }),
    cells: z
      .array(z.object({ mode: ModeSchema, collector: CollectorView, ...figures }))
      .openapi({ description: 'The cross table: one cell per mode and collector with anything on the day.' }),
    reversals: z
      .array(
        z.object({
          paymentId: UuidV7Schema,
          mode: ModeSchema,
          collector: CollectorView,
          cause: z.enum(['payment_reversed', 'cheque_bounced']),
          amountMinor: z.number().int().min(-SAFE).max(-1).openapi({ description: 'Negative.' }),
        }),
      )
      .max(1000)
      .openapi({
        description:
          "PAY-05 / PAY-07: the negative lines of the day, by payment id; each keeps the payment's mode and collector (OQ-171). At most 1000 (else 422 COLLECTION_LINES_LIMIT).",
      }),
    pending: z
      .array(
        z.object({
          paymentId: UuidV7Schema,
          mode: ModeSchema,
          collector: CollectorView,
          amountMinor: z.number().int().min(1).max(SAFE),
        }),
      )
      .max(1000)
      .openapi({
        description:
          'OQ-169: the payments waiting for confirmation at the end of the day (including ones recorded on earlier days), by payment id; never counted. Rebuilt from the stored approval history, so a past day answers the same after a later confirmation or rejection. At most 1000 (else 422 COLLECTION_LINES_LIMIT).',
      }),
    // I5 slice 9 fix (PAY-09, OQ-08, owner ruling R4; additive): the day's convenience fee line while pay.convenience_fee is on.
    convenienceFees: z
      .object({ count: z.number().int().min(0), amountMinor: z.number().int().min(0).max(SAFE) })
      .optional()
      .openapi({
        description:
          'The convenience fees payers bore on the online payments captured on the day, their own line (never inside collected); present only while pay.convenience_fee is on, for the unrestricted readers.',
      }),
  })
  .openapi('DailyCollections');
