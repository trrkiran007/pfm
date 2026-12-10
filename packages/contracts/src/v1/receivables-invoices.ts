import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { paginated, VersionSchema } from './shared';
import { ReceivablesParams } from './receivables';

/**
 * Receivables contract, I4 slice 2: ad-hoc invoices (BIL-08), their settlement state and cancellation (BIL-09, BIL-10),
 * and the billable accounts they are charged to (BR-MNY-04). Amounts are integer paise (BR-MNY-01); the currency is INR.
 * Numbers are display data only (ADR-0008): no path, lookup key or body field carries one. Bill-to names are shown on
 * reads and never stored or returned in clear by a replay (OQ-78).
 */

/** A calendar date, YYYY-MM-DD: an impossible day such as 2026-13-40 is a validation failure, never a database error. */
const LocalDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date YYYY-MM-DD')
  .refine((v) => {
    const [y, m, d] = v.split('-').map(Number) as [number, number, number];
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
  }, 'must be a real calendar date')
  .openapi({ format: 'date', example: '2026-11-23' });

export const InvoiceItemParams = ReceivablesParams.extend({ invoiceId: UuidV7Schema });
export const AccountItemParams = ReceivablesParams.extend({ accountId: UuidV7Schema });

const MAX_PAISE = 1_000_000_000_000;

/** BIL-08: exactly one of the two is named; the server refuses both or neither (400). */
export const InvoiceTargetBody = z
  .object({
    unitId: UuidV7Schema.optional().openapi({ description: 'The unit whose account is charged.' }),
    memberId: UuidV7Schema.optional().openapi({ description: 'The member whose account is charged.' }),
  })
  .strict()
  .openapi('InvoiceTarget');

/** BIL-07 / BR-MNY-02: a line in integer paise with its tax rate in basis points (1800 is 18%). */
const TaxInvoiceLineBody = z
  .object({
    description: z.string().trim().min(1).max(200),
    hsnSac: z
      .string()
      .regex(/^\d{2,8}$/, 'must be 2 to 8 digits')
      .nullable()
      .optional()
      .openapi({ description: 'HSN or SAC code, digits only.' }),
    taxRateBp: z.number().int().min(0).max(10_000).openapi({ example: 1800 }),
    amountMinor: z.number().int().min(1).max(MAX_PAISE).openapi({ example: 100000 }),
  })
  .strict()
  .openapi('InvoiceLineInput');

/**
 * m6: a line that names a charge head. The server takes the tax rate, HSN code and ledger from the head (as a recurring
 * run's lines do); the client sends no tax rule. The description defaults to the head's name.
 */
const ChargeHeadInvoiceLineBody = z
  .object({
    chargeHeadId: UuidV7Schema.openapi({
      description: 'A charge head of this property. Its tax rate, HSN code and ledger apply to the line.',
    }),
    description: z.string().trim().min(1).max(200).optional(),
    amountMinor: z.number().int().min(1).max(MAX_PAISE).openapi({ example: 100000 }),
  })
  .strict()
  .openapi('InvoiceChargeHeadLineInput');

/** One ad-hoc line: a charge head (m6) or the legacy shape with its tax rate typed in. Each refuses the other's fields. */
export const InvoiceLineBody = z.union([ChargeHeadInvoiceLineBody, TaxInvoiceLineBody]);

/** BIL-08: the ad-hoc invoice, posted at once; the issue date is the property's day (OQ-66). */
export const CreateInvoiceBody = z
  .object({
    target: InvoiceTargetBody,
    lines: z.array(InvoiceLineBody).min(1).max(50),
  })
  .strict()
  .openapi('CreateInvoice');

/** BIL-10: a reason and the version as last read (optimistic locking, CLAUDE.md section 8). */
export const CancelInvoiceBody = z
  .object({
    reason: z.string().trim().min(1).max(300),
    version: VersionSchema,
  })
  .strict()
  .openapi('CancelInvoice');

export const InvoiceLineView = z
  .object({
    id: UuidV7Schema,
    position: z.number().int(),
    kind: z.enum(['charge', 'round_off']),
    description: z.string(),
    hsnSac: z.string().nullable(),
    taxRateBp: z.number().int(),
    amountMinor: z.number().int(),
    taxMinor: z.number().int(),
    cgstMinor: z.number().int(),
    sgstMinor: z.number().int(),
  })
  .openapi('InvoiceLine');

export const InvoiceView = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    accountId: UuidV7Schema,
    number: z.string().nullable().openapi({ example: 'INV/2627/000001', description: 'Display only (ADR-0008).' }),
    financialYear: z.number().int().nullable().openapi({ example: 2026 }),
    status: z.enum(['draft', 'posted', 'partially_paid', 'paid', 'cancelled']),
    source: z.enum(['ad_hoc', 'recurring', 'opening']),
    // I6 slice 4 fix F11 (owner ruling R19, OQ-260; additive): the booking a booking invoice settles. The source enum stays frozen
    // (a booking invoice reads as ad_hoc).
    bookingId: UuidV7Schema.optional().openapi({
      example: '0195f3a0-0000-7000-8000-0000000004b1',
      description: 'The booking of a booking invoice (I6); absent for every other invoice.',
    }),
    issueDate: LocalDateSchema,
    dueDate: LocalDateSchema,
    isOverdue: z.boolean().openapi({ description: 'BR-BIL-06: computed on read in the property day, never stored.' }),
    currency: z.literal('INR'),
    subtotalMinor: z.number().int(),
    taxMinor: z.number().int(),
    roundOffMinor: z.number().int(),
    totalMinor: z.number().int(),
    amountPaidMinor: z.number().int(),
    previousBalanceMinor: z.number().int().openapi({ description: 'BR-MNY-04: shown apart; never part of the total.' }),
    billTo: z
      .object({
        memberId: UuidV7Schema,
        name: z.string().nullable().openapi({ description: 'Null once the person has been erased (OQ-78).' }),
      })
      .nullable(),
    collectingEntity: z.object({
      id: UuidV7Schema,
      legalName: z.string(),
      taxRegistration: z.string().nullable(),
    }),
    cancelledAt: z.string().nullable(),
    cancelReason: z.string().nullable(),
    version: z.number().int(),
    lines: z.array(InvoiceLineView).optional().openapi({ description: 'Present with include=lines.' }),
  })
  .openapi('Invoice');

export const InvoiceList = paginated('InvoiceList', InvoiceView);

/**
 * N1 / ADR-0008 A1 and C: the formats a document-number filter accepts: the full number as printed (the series prefix of 1 to
 * 4 capitals, digits or hyphens, the financial-year code and the six-digit sequence), or (OQ-170) the number without its
 * series prefix, `YYYY/NNNNNN`. Either is an exact match on the stored display number; never a partial match. I5 slice 7
 * (OQ-116): the receipt list reuses it.
 */
export const DocumentNumberFilterSchema = z
  .string()
  .regex(
    /^(?:[A-Z0-9-]{1,4}\/)?[0-9]{4}\/[0-9]{6}$/,
    'must be a document number such as INV/2627/000001, or the number without its series prefix such as 2627/000001',
  );

/** OQ-170 / ADR-0008 C: the description of the number query of the staff invoice and receipt lists. */
export const documentNumberFilterDescription = (kind: 'invoice' | 'receipt'): string =>
  `ADR-0008 A1 and C (OQ-170): an exact match on the ${kind} display number, either in full (PREFIX/YYYY/NNNNNN) or without its series prefix (YYYY/NNNNNN, matched exactly against the part after the prefix; documents of more than one series of the property may then match, and all are listed), inside this property; never a partial match; a search of this list only, never a lookup key. Shares one budget per tenant and user with the other staff number search (429).`;

/**
 * The staff list: cursor pages, filtered by account and state. `number` is a document-number filter (N1, ADR-0008):
 * an exact match on the display number, inside the property; the staff receipt list takes the same filter (OQ-116).
 */
export const InvoiceListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(500).optional(),
  fields: z.string().max(500).optional(),
  include: z.string().max(200).optional(),
  accountId: UuidV7Schema.optional(),
  status: z.enum(['draft', 'posted', 'partially_paid', 'paid', 'cancelled']).optional(),
  number: DocumentNumberFilterSchema.optional().openapi({
    description: documentNumberFilterDescription('invoice'),
    example: 'INV/2627/000001',
  }),
  /** BR-BIL-06: `true` lists the overdue ones (posted or partly paid past the due date), `false` the rest. */
  isOverdue: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  source: z.enum(['ad_hoc', 'recurring', 'opening']).optional(),
  issuedFrom: LocalDateSchema.optional(),
  issuedTo: LocalDateSchema.optional(),
  dueFrom: LocalDateSchema.optional(),
  dueTo: LocalDateSchema.optional(),
  /** API-08: the order of the page; the keyset is (date, id) for the dates and id for `id`. */
  sort: z.enum(['id', '-id', 'issueDate', '-issueDate', 'dueDate', '-dueDate']).optional(),
});

/** BIL-03 / BR-MNY-04: a billable account; dues and advance are kept apart (OQ-71). */
export const AccountView = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    unitId: UuidV7Schema.nullable(),
    memberId: UuidV7Schema.nullable(),
    balanceMinor: z.number().int().openapi({ description: 'Unpaid dues: the ledger recomputation (BR-MNY-04).' }),
    advanceBalanceMinor: z.number().int().openapi({ description: 'Unapplied credit, never netted against dues.' }),
    currency: z.literal('INR'),
    version: z.number().int(),
  })
  .openapi('BillableAccount');

export const AccountList = paginated('BillableAccountList', AccountView);
