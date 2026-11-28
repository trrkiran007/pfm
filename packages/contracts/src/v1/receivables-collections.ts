import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { PaymentDaySchema } from './receivables-payments';
import { ReadParamsSchema } from './shared';

/**
 * Receivables contract, I5 slice 7 (PAY-10, OQ-99; BR-MNY-01, BR-MNY-06; ADR-0011, ADR-0015 E): the daily collection summary of
 * a property, for cash handover. Integer minor units with the currency (paise; negative only for reversed amounts); the day
 * is property-local. Payments are counted on the day their receipt was issued (the posting day; a cheque when received);
 * reversals and bounces are separate negative lines on the day they posted; payments waiting for confirmation are shown
 * apart and never counted. Collectors are named by user id and staff display name only; no payer, unit or document number.
 */
const Minor = z.number().int();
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

const AmountView = z.object({ count: z.number().int().min(0), amountMinor: Minor }).openapi('CollectionAmount');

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
  collected: AmountView.openapi({ description: 'Payments whose receipt was issued on the day (positive).' }),
  reversed: AmountView.openapi({
    description: 'Reversals and bounces that posted on the day (negative amount; the original day is never changed).',
  }),
  netMinor: Minor.openapi({ description: 'collected + reversed; pending is never part of it.' }),
  pending: AmountView.openapi({
    description:
      'Payments waiting for confirmation recorded on the day (BR-PAY-06, BR-PAY-07): shown apart, never counted.',
  }),
};

export const DailyCollectionsView = z
  .object({
    propertyId: UuidV7Schema,
    date: z.string().openapi({ format: 'date', example: '2026-11-27' }),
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
          amountMinor: Minor.openapi({ description: 'Negative.' }),
        }),
      )
      .openapi({ description: 'PAY-05 / PAY-07: the negative lines of the day, by payment id.' }),
    pending: z
      .array(z.object({ paymentId: UuidV7Schema, mode: ModeSchema, collector: CollectorView, amountMinor: Minor }))
      .openapi({ description: 'The payments waiting for confirmation, by payment id; never counted.' }),
  })
  .openapi('DailyCollections');
