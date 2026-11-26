import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ReceivablesParams } from './receivables';
import { ListParamsSchema, paginated, ReadParamsSchema, VersionSchema } from './shared';

/**
 * Receivables contract, I5 slice 2 (PAY-04, PAY-06, BR-PAY-06, BR-PAY-07, BR-PAY-08, RCT-01, RCT-02, OQ-07, OQ-102, OQ-114;
 * ADR-0007, ADR-0008): offline payments other than cheques, their confirmation or rejection, and receipts. Amounts are integer
 * paise up to 2^53-1 (BR-MNY-01); dates are property-local YYYY-MM-DD (BR-MNY-06). Receipt numbers are display data only: no
 * path, query or body field carries one (the ADR-0008 A1 staff search is not part of this slice).
 */
const MAX_SAFE_PAISE = Number.MAX_SAFE_INTEGER;
const Paise = z.number().int().min(1).max(MAX_SAFE_PAISE);
const LocalDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date YYYY-MM-DD')
  .openapi({ format: 'date', example: '2026-11-26' });
const Text100 = z.string().trim().min(1).max(100);

export const PaymentItemParams = ReceivablesParams.extend({ paymentId: UuidV7Schema });
export const ReceiptItemParams = ReceivablesParams.extend({ receiptId: UuidV7Schema });

/** PAY-04: the offline modes recorded in this slice (cheques follow their own lifecycle, slice 3). */
export const OfflineModeSchema = z.enum(['cash', 'bank_transfer', 'upi', 'demand_draft']);
const PaymentModeSchema = z.enum(['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online']);
const PaymentStateSchema = z.enum([
  'initiated',
  'success',
  'failed',
  'pending_confirmation',
  'rejected',
  'reversed',
  'received',
  'deposited',
  'cleared',
  'bounced',
]);
const ReceiptStateSchema = z.enum(['provisional', 'issued', 'cancelled']);
const ApprovalKindSchema = z.enum(['cash_limit', 'backdate', 'reversal']);

/** PAY-04 / PAY-06 / OQ-102: one billable account per payment; an optional invoice-level manual allocation (OQ-114). */
export const RecordOfflinePaymentBody = z
  .object({
    accountId: UuidV7Schema,
    mode: OfflineModeSchema,
    amountMinor: Paise,
    paymentDate: LocalDateSchema,
    reference: Text100.nullable().optional().openapi({ example: 'UTR-SYNTH-0001' }),
    bankName: Text100.nullable().optional().openapi({ example: 'Synthetic Test Bank' }),
    allocations: z
      .array(z.object({ invoiceId: UuidV7Schema, amountMinor: Paise }).strict())
      .max(200)
      .nullable()
      .optional()
      .openapi({ description: 'PAY-06: staff allocation per invoice; absent allocates oldest due first (BR-PAY-04).' }),
  })
  .strict()
  .openapi('RecordOfflinePayment');

/** OQ-07: a decision at the version as last read; `kind` decides one waiting approval, absent every one the decider may give. */
export const ConfirmPaymentBody = z
  .object({ version: VersionSchema, kind: z.enum(['cash_limit', 'backdate']).optional() })
  .strict()
  .openapi('ConfirmPayment');

/** OQ-07: a rejection carries its reason (1 to 500 characters after trimming). */
export const RejectPaymentBody = z
  .object({
    version: VersionSchema,
    kind: z.enum(['cash_limit', 'backdate']).optional(),
    reason: z
      .string()
      .max(2000)
      .openapi({ description: 'OQ-07: 1 to 500 characters.', example: 'Cash not handed over' }),
  })
  .strict()
  .openapi('RejectPayment');

export const PaymentListQuery = ListParamsSchema.extend({
  accountId: UuidV7Schema.optional(),
  state: PaymentStateSchema.optional(),
})
  .strict()
  .openapi('PaymentListQuery');

export const ReceiptListQuery = ListParamsSchema.extend({
  accountId: UuidV7Schema.optional(),
  state: ReceiptStateSchema.optional(),
})
  .strict()
  .openapi('ReceiptListQuery');

export const PaymentReadQuery = ReadParamsSchema.strict().openapi('PaymentReadQuery');

const AllocationView = z
  .object({
    invoiceId: UuidV7Schema,
    amountMinor: z.number().int(),
    lines: z.array(z.object({ lineId: UuidV7Schema, amountMinor: z.number().int() })),
  })
  .openapi('PaymentAllocation');

const ApprovalView = z
  .object({
    kind: ApprovalKindSchema,
    decision: z.enum(['approved', 'rejected']).nullable(),
    reason: z.string().nullable(),
    decidedBy: UuidV7Schema.nullable(),
    decidedAt: z.string().nullable(),
  })
  .openapi('PaymentApproval');

const ReceiptRefView = z
  .object({
    id: UuidV7Schema,
    number: z.string().openapi({ description: 'Display only (ADR-0008).', example: 'RCT/2627/000001' }),
    state: ReceiptStateSchema,
  })
  .openapi('ReceiptRef');

export const PaymentView = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    accountId: UuidV7Schema,
    collectingEntityId: UuidV7Schema,
    channel: z.enum(['offline', 'online']),
    mode: PaymentModeSchema,
    state: PaymentStateSchema,
    amountMinor: z.number().int(),
    currency: z.literal('INR'),
    paymentDate: LocalDateSchema,
    reference: z.string().nullable(),
    bankName: z.string().nullable(),
    recordedBy: UuidV7Schema.nullable(),
    approvalLimits: z.object({
      cashLimitMinor: z.number().int().nullable(),
      backdateLimitDays: z.number().int().nullable(),
    }),
    allocatedMinor: z.number().int(),
    advanceMinor: z.number().int(),
    allocations: z.array(AllocationView),
    approvals: z.array(ApprovalView),
    receipt: ReceiptRefView.nullable(),
    postedAt: z.string().nullable(),
    createdAt: z.string(),
    version: z.number().int(),
  })
  .openapi('Payment');

export const PaymentList = paginated('PaymentList', PaymentView);

export const ReceiptView = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    paymentId: UuidV7Schema,
    accountId: UuidV7Schema,
    collectingEntityId: UuidV7Schema,
    number: z
      .string()
      .openapi({ description: 'Display only (ADR-0008): never a lookup key.', example: 'RCT/2627/000001' }),
    financialYear: z.number().int(),
    state: ReceiptStateSchema,
    amountMinor: z.number().int(),
    currency: z.literal('INR'),
    issueDate: LocalDateSchema,
    issuedAt: z.string(),
    version: z.number().int(),
  })
  .openapi('Receipt');

export const ReceiptList = paginated('ReceiptList', ReceiptView);

/** BR-ACC-02: a consumer's view of a payment: no recorder, approvals or limits. */
export const ConsumerPaymentView = z
  .object({
    id: UuidV7Schema,
    propertyId: UuidV7Schema,
    accountId: UuidV7Schema,
    mode: PaymentModeSchema,
    state: PaymentStateSchema,
    amountMinor: z.number().int(),
    currency: z.literal('INR'),
    paymentDate: LocalDateSchema,
    allocations: z.array(AllocationView),
    receipt: ReceiptRefView.nullable(),
  })
  .openapi('ConsumerPayment');

export const ConsumerPaymentList = paginated('ConsumerPaymentList', ConsumerPaymentView);
