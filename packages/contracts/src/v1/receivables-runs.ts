import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ReceivablesParams } from './receivables';
import { ListParamsSchema, paginated, ReadParamsSchema, VersionSchema } from './shared';

/**
 * Receivables contract, I4 slice 5: invoice runs (BIL-05 preview, batched post, resume, discard) and the bulk ad-hoc run
 * (BIL-08). Money is integer paise (CLAUDE.md section 8, BR-MNY-01): a JSON integer no larger than 2^53-1. Ids are UUID v7
 * in every path and body reference; a run is never addressed by an invoice number (ADR-0008).
 */

export const InvoiceRunItemParams = ReceivablesParams.extend({ runId: UuidV7Schema });
export const InvoiceRunItemsParams = ReceivablesParams.extend({ runId: UuidV7Schema });

const PaiseSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).openapi({
  description: 'Integer paise, above zero and at most 2^53-1 (BR-MNY-01). Never a decimal.',
  example: 50000,
});

/** A calendar day, YYYY-MM-DD, valid as a date (no 2026-13-40). */
const DateSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, 'must be a calendar date, YYYY-MM-DD')
  .openapi({ example: '2026-12-01' });

/**
 * C2: a period the caller names is a real day of 2000 to 2999 (the Slice 1 year rule, financialYear). A year before 2000,
 * or a day the calendar does not have (2026-02-30), is 400 VALIDATION_FAILED, never a server error.
 */
const isCalendarDay = (text: string): boolean => {
  const [y, m, d] = text.split('-').map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
};
const PeriodDaySchema = DateSchema.refine(
  (text) => Number(text.slice(0, 4)) >= 2000 && Number(text.slice(0, 4)) <= 2999,
  {
    message: 'must be a day of 2000 to 2999',
  },
).refine(isCalendarDay, { message: 'must be a day of the calendar' });

const RunStateSchema = z.enum(['previewed', 'awaiting_approval', 'posting', 'posted', 'failed', 'discarded']);
const RunKindSchema = z.enum(['recurring', 'ad_hoc']);

/**
 * BIL-05 / BIL-08: a preview. `recurring` plans the property's units for the period of `period` (the property's day when
 * absent). `ad_hoc` bills the named units or members the given charge-head lines (any head of the property, BIL-08).
 */
export const PreviewInvoiceRunBody = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('recurring'),
        period: PeriodDaySchema.optional().openapi({
          description:
            'Any day of the period to bill. The period follows the property cycle (OQ-63). Defaults to the property day.',
        }),
      })
      .strict(),
    z
      .object({
        kind: z.literal('ad_hoc'),
        targets: z
          .array(
            z
              .object({
                kind: z.enum(['unit', 'member']),
                id: UuidV7Schema,
              })
              .strict(),
          )
          .min(1)
          .max(5000)
          .openapi({ description: 'The units or members billed. A target appears once.' }),
        lines: z
          .array(
            z
              .object({
                chargeHeadId: UuidV7Schema,
                amountMinor: PaiseSchema,
                description: z.string().trim().min(1).max(200).nullish(),
              })
              .strict(),
          )
          .min(1)
          .max(50)
          .openapi({ description: 'The lines of every target. A charge head appears once.' }),
      })
      .strict(),
  ])
  .openapi('PreviewInvoiceRun');

/** The version as last read: posting, resuming and discarding are version-checked (CLAUDE.md section 8). */
export const RunVersionBody = z.object({ version: VersionSchema }).strict().openapi('InvoiceRunVersion');

export const ListInvoiceRunsQuery = ListParamsSchema.extend({
  state: RunStateSchema.optional(),
  kind: RunKindSchema.optional(),
});

export const InvoiceRunItemsQuery = ListParamsSchema.extend({
  state: z.enum(['ready', 'posted', 'skipped', 'exception']).optional(),
  code: z
    .string()
    .regex(/^[A-Z_]{1,40}$/, 'an upper-case code, such as NO_FEE_PLAN')
    .optional(),
});

export const InvoiceRunReadQuery = ReadParamsSchema;

const CountsSchema = z
  .object({
    items: z.number().int().min(0),
    ready: z.number().int().min(0),
    posted: z.number().int().min(0),
    skipped: z.number().int().min(0),
    exception: z.number().int().min(0),
  })
  .openapi('InvoiceRunCounts');

const DanglingSchema = z
  .object({
    assignmentId: UuidV7Schema,
    targetType: z.string(),
    targetId: UuidV7Schema,
  })
  .openapi('InvoiceRunDangling');

/** One item of a run: an account subject with its state, its code (an exception or a skip) and its total in paise. */
export const InvoiceRunItemView = z
  .object({
    id: UuidV7Schema,
    position: z.number().int().min(1),
    subjectKind: z.enum(['unit', 'member']),
    subjectId: UuidV7Schema,
    accountId: UuidV7Schema.nullable(),
    state: z.enum(['ready', 'posted', 'skipped', 'exception']),
    code: z.string().nullable().openapi({ example: 'NO_FEE_PLAN' }),
    warnings: z.array(z.string()).openapi({ example: ['VACANT_UNIT'] }),
    feePlanId: UuidV7Schema.nullable(),
    feePlanVersion: z.number().int().min(1).nullable(),
    totalMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    invoiceId: UuidV7Schema.nullable(),
  })
  .openapi('InvoiceRunItem');

/** A run as the API states it: its state, its counts, its dates once posting starts, and its snapshot hash (OQ-66). */
export const InvoiceRunView = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    kind: RunKindSchema,
    state: RunStateSchema,
    periodStart: DateSchema.nullable(),
    periodEnd: DateSchema.nullable(),
    cycle: z.enum(['monthly', 'quarterly', 'half_yearly', 'yearly']).nullable(),
    issueDate: DateSchema.nullable().openapi({
      description: 'Fixed when posting starts (OQ-66); never changes after.',
    }),
    dueDate: DateSchema.nullable(),
    batchSize: z.number().int().min(1).max(1000),
    snapshotHash: z
      .string()
      .length(64)
      .openapi({ description: 'SHA-256 of the planning content (no names, no line ids).' }),
    counts: CountsSchema,
    currency: z.literal('INR'),
    totalMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).openapi({
      description: 'The previewed total of the ready items; fixed at the preview (A1).',
    }),
    postedTotalMinor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).openapi({
      description: 'The sum of the posted invoices, recomputed from the items (A1).',
    }),
    failureCode: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    version: z.number().int().min(1),
    dangling: z.array(DanglingSchema).optional().openapi({
      description: 'Preview only (m11): assignments whose target the property no longer holds. Never dropped.',
    }),
    items: z.array(InvoiceRunItemView).optional().openapi({ description: 'include=items: the first page of items.' }),
  })
  .openapi('InvoiceRun');

export const InvoiceRunList = paginated('InvoiceRunList', InvoiceRunView);
export const InvoiceRunItemList = paginated('InvoiceRunItemList', InvoiceRunItemView);
