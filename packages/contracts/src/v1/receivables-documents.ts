import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ListParamsSchema, paginated, ReadParamsSchema } from './shared';
import { AccountItemParams, AccountView } from './receivables-invoices';

/**
 * Receivables contract, I4 slice 7 part 4: the documents of an invoice and an account (BIL-07 PDF link, BIL-13 statement
 * and statement exports, API-07 signed links). Numbers are display data only (ADR-0008): no path, lookup key or query
 * filter carries one; a storage key is never shown. Dates are property-local YYYY-MM-DD (BR-MNY-06); amounts are paise.
 */
const LocalDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date YYYY-MM-DD')
  .openapi({ format: 'date', example: '2026-04-01' });

/** Path of one export of one account: both ids are UUID v7 (ADR-0008). */
export const StatementExportItemParams = AccountItemParams.extend({ exportId: UuidV7Schema });

/** BIL-13: the statement range, both ends inclusive; `fields`/`include` as on every read (API-08). */
export const StatementQuery = ReadParamsSchema.extend({ from: LocalDateSchema, to: LocalDateSchema }).openapi(
  'StatementQuery',
);

/** BIL-13: the body of an export request; the same range rules as the statement. */
export const StatementRangeBody = z
  .object({ from: LocalDateSchema, to: LocalDateSchema })
  .strict()
  .openapi('StatementRangeRequest');

/** API-07: a signed link and the instant it stops working. Only the link is returned, never a storage key. */
export const SignedLinkView = z
  .object({
    url: z.string().openapi({ example: 'https://objects.example.test/receivables/...?X-Expires=...' }),
    expiresAt: z.string().datetime().openapi({ example: '2026-11-24T09:05:00.000Z' }),
  })
  .openapi('SignedLink');

const MoneyView = z.object({ balanceMinor: z.number().int(), advanceMinor: z.number().int() });

const StatementLineView = z
  .object({
    seq: z.number().int(),
    businessDate: LocalDateSchema,
    /**
     * m9 (fix 3): the ledger's entry types (BR-MNY-04). OQ-117 / OQ-121: the payment types are appended additively before
     * general availability; clients must tolerate a value they do not know.
     */
    entryType: z
      .enum([
        'opening_due',
        'opening_advance',
        'invoice_posted',
        'invoice_cancelled',
        'credit_applied',
        'credit_reversed',
        'payment_received',
        'payment_reversed',
        'cheque_bounced',
        'allocation_cleared',
        // OQ-271 (owner ruling R23, I6 slice 5 fix F9): a booking refund credited as a lot.
        'booking_refund',
        // OQ-294 (owner ruling R32, I6 slice 8): a released booking deposit credited as a lot.
        'deposit_released',
      ])
      .openapi({
        description:
          'The ledger entry type (BR-MNY-04). OQ-121: values may be added before general availability; clients must tolerate unknown values.',
      }),
    refType: z.string(),
    refId: UuidV7Schema,
    balanceDeltaMinor: z.number().int(),
    advanceDeltaMinor: z.number().int(),
    runningBalanceMinor: z.number().int(),
    runningAdvanceMinor: z.number().int(),
  })
  .openapi('StatementLine');

/** BIL-13: the statement of one account for a period: opening, ledger lines with running balances, closing (BR-MNY-04). */
export const StatementView = z
  .object({
    accountId: UuidV7Schema,
    from: LocalDateSchema,
    to: LocalDateSchema,
    currency: z.literal('INR'),
    opening: MoneyView,
    lines: z.array(StatementLineView),
    closing: MoneyView,
  })
  .openapi('Statement');

/** BIL-13: one statement export. `url` and `urlExpiresAt` are set exactly when `state` is rendered. */
export const StatementExportView = z
  .object({
    id: UuidV7Schema,
    accountId: UuidV7Schema,
    from: LocalDateSchema,
    to: LocalDateSchema,
    state: z.enum(['requested', 'rendered']),
    url: z.string().nullable(),
    urlExpiresAt: z.string().datetime().nullable(),
  })
  .openapi('StatementExport');

/**
 * BR-ACC-02 / OQ-78: the consumer reads name the property by query (the active one when omitted). Strict: no other key is
 * accepted, so the staff `number` filter does not exist under /me (ADR-0008).
 */
const PropertyQuery = z.object({
  propertyId: UuidV7Schema.optional().openapi({
    description: 'The property to read in. Omitted, the caller’s active property is used (IAM-06).',
  }),
});

export const ConsumerListQuery = ListParamsSchema.extend(PropertyQuery.shape).strict().openapi('ConsumerListQuery');
export const ConsumerReadQuery = ReadParamsSchema.extend(PropertyQuery.shape).strict().openapi('ConsumerReadQuery');
export const ConsumerStatementQuery = StatementQuery.extend(PropertyQuery.shape)
  .strict()
  .openapi('ConsumerStatementQuery');
export const ConsumerPropertyQuery = PropertyQuery.strict().openapi('ConsumerPropertyQuery');

/** BR-ACC-02: the consumer's paths name ids only (the property is a query), so the staff path params do not apply. */
export const ConsumerAccountParams = z.object({ accountId: UuidV7Schema });
export const ConsumerInvoiceParams = z.object({ invoiceId: UuidV7Schema });
export const ConsumerExportParams = z.object({ accountId: UuidV7Schema, exportId: UuidV7Schema });

/** OQ-78: an invoice as the consumer sees it: display number, dates, amounts and state; no bill-to contact, no bank. */
export const ConsumerInvoiceView = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    accountId: UuidV7Schema,
    number: z
      .string()
      .openapi({ description: 'Display only (ADR-0008); never a lookup key.', example: 'INV/2026-27/000012' }),
    /** m9 (fix 3): a consumer never sees a draft; the settlement states of a posted invoice (BIL-09). */
    status: z.enum(['posted', 'partially_paid', 'paid', 'cancelled']),
    issueDate: LocalDateSchema,
    dueDate: LocalDateSchema,
    unitLabel: z.string().nullable(),
    subtotalMinor: z.number().int(),
    taxMinor: z.number().int(),
    roundOffMinor: z.number().int(),
    totalMinor: z.number().int(),
    previousBalanceMinor: z.number().int(),
    amountPaidMinor: z.number().int(),
    currency: z.literal('INR'),
    lines: z
      .array(
        z.object({
          position: z.number().int(),
          kind: z.string(),
          description: z.string(),
          hsnSac: z.string().nullable(),
          amountMinor: z.number().int(),
          taxMinor: z.number().int(),
        }),
      )
      .optional()
      .openapi({ description: 'Present with include=lines.' }),
  })
  .openapi('ConsumerInvoice');

export const ConsumerInvoiceList = paginated('ConsumerInvoiceList', ConsumerInvoiceView);

/** BR-ACC-02: an account page for the consumer; the same account shape as staff (AccountView). */
export const ConsumerAccountList = paginated('ConsumerAccountList', AccountView);
