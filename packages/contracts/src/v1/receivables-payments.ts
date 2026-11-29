import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ReceivablesParams } from './receivables';
import { DocumentNumberFilterSchema, documentNumberFilterDescription } from './receivables-invoices';
import { ListParamsSchema, paginated, ReadParamsSchema, VersionSchema } from './shared';

/**
 * Receivables contract, I5 slice 2 (PAY-04, PAY-06, BR-PAY-06, BR-PAY-07, BR-PAY-08, RCT-01, RCT-02, OQ-07, OQ-102, OQ-114;
 * ADR-0007, ADR-0008): offline payments other than cheques, their confirmation or rejection, and receipts. Amounts are integer
 * paise up to 2^53-1 (BR-MNY-01); dates are property-local YYYY-MM-DD (BR-MNY-06). Receipt numbers are display data only: no
 * path or body field carries one; the one query allowance is the ADR-0008 A1 staff search of the receipt list (I5 slice 7).
 */
const MAX_SAFE_PAISE = Number.MAX_SAFE_INTEGER;
const Paise = z.number().int().min(1).max(MAX_SAFE_PAISE);
const LocalDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date YYYY-MM-DD')
  .openapi({ format: 'date', example: '2026-11-26' });
const Text100 = z.string().trim().min(1).max(100);

/**
 * F5 (contract-tester D1): a payment date is a real calendar day of 2000 to 2999, as the I4 invoice and run contracts: an
 * impossible day (2026-02-30) or a year outside the range is 400 VALIDATION_FAILED, never a server error.
 */
const isCalendarDay = (text: string): boolean => {
  const [y, m, d] = text.split('-').map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
};
export const PaymentDaySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date YYYY-MM-DD')
  .refine((text) => Number(text.slice(0, 4)) >= 2000 && Number(text.slice(0, 4)) <= 2999, {
    message: 'must be a day of 2000 to 2999',
  })
  .refine(isCalendarDay, { message: 'must be a real calendar date' })
  .openapi({ format: 'date', example: '2026-11-26' });

const ManualAllocationItem = z.object({ invoiceId: UuidV7Schema, amountMinor: Paise }).strict();

export const PaymentItemParams = ReceivablesParams.extend({ paymentId: UuidV7Schema });
export const ReceiptItemParams = ReceivablesParams.extend({ receiptId: UuidV7Schema });

/** PAY-04: the offline modes recorded in this slice (cheques follow their own lifecycle, slice 3). */
export const OfflineModeSchema = z.enum(['cash', 'bank_transfer', 'upi', 'demand_draft']);
/** I5 slice 3 (PAY-04, PAY-05): every offline mode a payment is recorded with, the cheque included. */
const RecordModeSchema = z.enum(['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft']);
/** PAY-04: a cheque number is 1 to 20 letters, digits or hyphens. */
const ChequeNumberSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,20}$/, 'must be 1 to 20 letters, digits or hyphens')
  .openapi({ example: '000123' });
/** OQ-119: an instrument key the upload route issued (receivables/<tenant>/<property>/instruments/<uuid>). */
const InstrumentKeySchema = z
  .string()
  .max(300)
  .regex(/^[a-z0-9][a-z0-9/._-]*$/, 'must be a key issued by the instrument upload route')
  .openapi({
    example:
      'receivables/0196f4e0-7777-7fff-8aaa-000000000001/0196f4e0-7777-7fff-8aaa-000000000001/instruments/0196f4e0-7777-7fff-8aaa-000000000030',
  });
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
    mode: RecordModeSchema.openapi({
      description:
        'PAY-04 / PAY-05: a cheque (slice 3) needs chequeNumber, chequeDate and bankName; front desk records cash only.',
    }),
    amountMinor: Paise,
    paymentDate: PaymentDaySchema,
    reference: Text100.nullable().optional().openapi({ example: 'UTR-SYNTH-0001' }),
    bankName: Text100.nullable().optional().openapi({ example: 'Synthetic Test Bank' }),
    allocations: z
      .array(ManualAllocationItem)
      .max(200)
      .nullable()
      .optional()
      .openapi({ description: 'PAY-06: staff allocation per invoice; absent allocates oldest due first (BR-PAY-04).' }),
    chequeNumber: ChequeNumberSchema.nullable()
      .optional()
      .openapi({ description: 'PAY-04: required for a cheque, refused for any other mode (400).' }),
    chequeDate: PaymentDaySchema.nullable().optional().openapi({
      description: 'PAY-04: the date on the cheque; required for a cheque, refused for any other mode (400).',
    }),
    instrumentUploadKey: InstrumentKeySchema.nullable().optional().openapi({
      description:
        'OQ-119: the key from POST .../payments/instrument-uploads of this property, used by no other payment; any other key is 400.',
    }),
  })
  .strict()
  .openapi('RecordOfflinePayment');

/**
 * PAY-05 / ADR-0011: a cheque status at the version as last read: deposited, cleared or bounced on a property-local day (no
 * later than today and no earlier than the cheque's previous date); a bounce carries its reason.
 */
export const ChequeStatusBody = z
  .object({
    version: VersionSchema,
    status: z.enum(['deposited', 'cleared', 'bounced']),
    date: PaymentDaySchema.openapi({
      description: 'The property-local day it happened; not in the future, not before the cheque’s previous date.',
    }),
    reason: z.string().trim().min(1).max(500).optional().openapi({
      description:
        'PAY-05: required with bounced (1 to 500 characters after trimming), refused otherwise. Staff only; never audited in clear.',
      example: 'Funds insufficient',
    }),
    waiveCharge: z.boolean().optional().openapi({
      description:
        'OQ-131: with bounced only, waive the property’s configured bounce charge for this bounce (audited; the history records the outcome waived).',
    }),
  })
  .strict()
  .openapi('ChequeStatusChange');

/** OQ-119 / API-07: the photo of a payment instrument is a PNG, a JPEG or a PDF of at most 5 MiB. */
export const InstrumentUploadBody = z
  .object({ contentType: z.enum(['image/png', 'image/jpeg', 'application/pdf']) })
  .strict()
  .openapi('PaymentInstrumentUploadRequest');

export const InstrumentUploadView = z
  .object({
    key: z.string(),
    url: z.string(),
    fields: z.record(z.string()),
    expiresAt: z.string(),
    maxBytes: z.number().int(),
  })
  .openapi('PaymentInstrumentUpload', {
    description:
      'API-07 / OQ-119: POST the file as multipart form-data to `url` with `fields` before `expiresAt`, then record the payment with `instrumentUploadKey`.',
  });

/**
 * OQ-07: a decision at the version as last read; `kind` decides one waiting approval, absent every one the decider may give.
 * Architect M4 (F4): `allocation` is the approver's explicit, audited allocation for the confirmation that posts the payment:
 * `oldest_due`, or a list of invoice amounts. It is the way past ALLOCATION_STALE; the recorded intent stays on the payment.
 */
export const ConfirmPaymentBody = z
  .object({
    version: VersionSchema,
    kind: z.enum(['cash_limit', 'backdate']).optional(),
    allocation: z
      .union([z.literal('oldest_due'), z.array(ManualAllocationItem).min(1).max(200)])
      .optional()
      .openapi({
        description:
          'PAY-06 / architect M4: only with the confirmation that posts the payment; oldest_due, or invoice amounts (each invoice once). Audited.',
      }),
  })
  .strict()
  .openapi('ConfirmPayment');

/** OQ-07: a rejection carries its reason (1 to 500 characters after trimming, as the server checks it). */
export const RejectPaymentBody = z
  .object({
    version: VersionSchema,
    kind: z.enum(['cash_limit', 'backdate']).optional(),
    reason: z.string().trim().min(1).max(500).openapi({
      description: 'OQ-07: 1 to 500 characters after trimming leading and trailing spaces.',
      example: 'Cash not handed over',
    }),
  })
  .strict()
  .openapi('RejectPayment');

/** I5 slice 5 (PAY-07): a reversal request names its reason (1 to 500 characters after trimming). */
export const RequestReversalBody = z
  .object({
    reason: z.string().trim().min(1).max(500).openapi({
      description:
        'PAY-07: why the payment is reversed; 1 to 500 characters after trimming. Shown to staff, never audited.',
      example: 'Recorded against the wrong flat',
    }),
  })
  .strict()
  .openapi('RequestPaymentReversal');

/** I5 slice 5 (PAY-07, OQ-07): an approval names the request's version as last read. */
export const ApproveReversalBody = z.object({ version: VersionSchema }).strict().openapi('ApprovePaymentReversal');

/** I5 slice 5 (PAY-07, OQ-07): a rejection names the request's version and its reason. */
export const RejectReversalBody = z
  .object({
    version: VersionSchema,
    reason: z.string().trim().min(1).max(500).openapi({
      description: 'OQ-07: 1 to 500 characters after trimming leading and trailing spaces.',
      example: 'Not a duplicate',
    }),
  })
  .strict()
  .openapi('RejectPaymentReversal');

/** I5 slice 5 (PAY-07): a reversal request is addressed by its payment and its own id (ADR-0008: never a number). */
export const ReversalRequestParams = PaymentItemParams.extend({ requestId: UuidV7Schema });

export const PaymentListQuery = ListParamsSchema.extend({
  accountId: UuidV7Schema.optional(),
  state: PaymentStateSchema.optional(),
  mode: PaymentModeSchema.optional().openapi({ description: 'PAY-05: mode=cheque is the cheque register.' }),
  /** I5 slice 8 fix (coordinator default Q5, PAY-07): the reversal queue. */
  reversalRequest: z.enum(['pending']).optional().openapi({
    description:
      'PAY-07 / OQ-07 (I5 slice 8 fix, additive): pending lists only the payments with a reversal request waiting for a decision (the reversal queue).',
  }),
})
  .strict()
  .openapi('PaymentListQuery');

export const ReceiptListQuery = ListParamsSchema.extend({
  accountId: UuidV7Schema.optional(),
  state: ReceiptStateSchema.optional(),
  /** I5 slice 7 (ADR-0008 A1 and C, OQ-116, OQ-170, RCT-02): an exact match on the display number, as the invoice filter (N1). */
  number: DocumentNumberFilterSchema.optional().openapi({
    description: documentNumberFilterDescription('receipt'),
    example: 'RCT/2627/000001',
  }),
})
  .strict()
  .openapi('ReceiptListQuery');

export const PaymentReadQuery = ReadParamsSchema.strict().openapi('PaymentReadQuery');

const AllocationView = z
  .object({
    invoiceId: UuidV7Schema,
    amountMinor: z.number().int(),
    lines: z.array(z.object({ lineId: UuidV7Schema, amountMinor: z.number().int() })),
    provisional: z.literal(true).optional().openapi({
      description:
        'OQ-05: present (true) only on a cheque’s allocation before clearance with credit on receipt off: it pays nothing yet.',
    }),
  })
  .openapi('PaymentAllocation');

const ChequeStatusView = z
  .object({
    fromState: PaymentStateSchema.nullable(),
    toState: PaymentStateSchema,
    statusDate: LocalDateSchema,
    reason: z.string().nullable(),
    bounceChargeOutcome: z
      .enum([
        'none',
        'charged',
        'charge_head_inactive',
        'unit_not_billable',
        'member_archived',
        'party_mismatch',
        'charge_not_postable',
        'waived',
      ])
      .nullable()
      .openapi({
        description:
          'OQ-103 / OQ-127 / OQ-131 / OQ-133: on a bounce, what happened to the bounce charge. Clients tolerate values added later (OQ-121).',
      }),
    bounceChargeInvoiceId: UuidV7Schema.nullable(),
    by: UuidV7Schema.nullable(),
    at: z.string(),
  })
  .openapi('ChequeStatus');

const ChequeView = z
  .object({
    number: z.string().nullable().openapi({ description: 'Display only (ADR-0008): never a lookup key.' }),
    date: LocalDateSchema.nullable(),
    creditOnReceipt: z.boolean().nullable().openapi({
      description: 'OQ-05: the setting fixed when the cheque was received; null while it waits for confirmation.',
    }),
    history: z.array(ChequeStatusView),
  })
  .openapi('Cheque');

const ApprovalView = z
  .object({
    kind: ApprovalKindSchema,
    decision: z.enum(['approved', 'rejected']).nullable(),
    reason: z.string().nullable(),
    decidedBy: UuidV7Schema.nullable(),
    decidedAt: z.string().nullable(),
  })
  .openapi('PaymentApproval');

/** I5 slice 5 (PAY-07, OQ-07): one reversal request of a payment and its decision. */
const ReversalRequestView = z
  .object({
    id: UuidV7Schema,
    state: z.enum(['pending', 'approved', 'rejected']),
    reason: z.string().openapi({ description: 'The requester’s reason.' }),
    requestedBy: UuidV7Schema,
    requestedAt: z.string().datetime(),
    decidedBy: UuidV7Schema.nullable(),
    decidedAt: z.string().datetime().nullable(),
    decisionReason: z
      .string()
      .nullable()
      .openapi({ description: 'The decider’s reason (a rejection always has one).' }),
    version: z
      .number()
      .int()
      .min(1)
      .openapi({ description: 'The request’s version: the approve and reject bodies name it.' }),
  })
  .openapi('PaymentReversalRequest');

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
    reversalRequests: z.array(ReversalRequestView).openapi({
      description:
        'I5 slice 5 (PAY-07): the reversal requests of the payment with their decisions, oldest first. Additive: clients tolerate unknown fields.',
    }),
    receipt: ReceiptRefView.nullable(),
    cheque: ChequeView.nullable().openapi({
      description: 'PAY-04 / PAY-05: the cheque fields and history; null for other modes.',
    }),
    instrumentUploadKey: z.string().nullable(),
    postedAt: z.string().nullable(),
    createdAt: z.string(),
    version: z.number().int(),
    duplicateReference: z
      .object({ paymentIds: z.array(UuidV7Schema) })
      .optional()
      .openapi({
        description:
          'OQ-125: on a record response only, when a non-cash payment of the same mode and reference (trimmed, any case) was recorded in the property and not rejected. A warning: the payment is recorded all the same.',
      }),
    duplicateCheque: z
      .object({ paymentIds: z.array(UuidV7Schema) })
      .optional()
      .openapi({
        description:
          'OQ-130: on a record response only, when a cheque of the same bank (trimmed, spaces collapsed, any case) and cheque number (trimmed, any case) was recorded in the property and not rejected (bounced included). A warning: the cheque is recorded all the same.',
      }),
  })
  .openapi('Payment');

export const PaymentList = paginated('PaymentList', PaymentView);

const PaymentGatewayView = z
  .object({
    orderId: z.string().nullable().openapi({ example: 'order_SYNTH0000001' }),
    paymentId: z.string().nullable().openapi({
      description: 'The gateway payment id once the gateway reported a capture; null before.',
      example: 'pay_SYNTH0000001',
    }),
    captureReview: z.enum(['amount_mismatch', 'second_capture', 'method_mismatch']).nullable().openapi({
      description:
        'OQ-142: why a capture was posted straight to advance credit and flagged for review; method_mismatch (I5 slice 9 fix, C1): the order was paid by another method than the one its convenience fee was computed for (posted as usual, the fee unchanged); null otherwise. Clients tolerate values added later (OQ-121).',
    }),
    // I5 slice 9 (PAY-09, OQ-08, additive): present only when the payer bore a convenience fee.
    convenienceFee: z
      .object({
        method: z.enum(['upi', 'card', 'netbanking', 'wallet']).nullable(),
        amountMinor: z.number().int().min(1),
      })
      .optional()
      .openapi({ description: 'OQ-08: the convenience fee the payer bore, its own line; absent without one.' }),
    orderAmountMinor: z.number().int().optional().openapi({
      description: 'OQ-08: the order amount at the gateway (the amount plus the fee); absent without a fee.',
    }),
  })
  .nullable()
  .optional()
  .openapi({
    description:
      'I5 slice 8 (PAY-01, PAY-03, additive): on the staff payment detail only (never a list, never /me), the gateway order and payment ids of an online payment; null for an offline payment. Ids only: no secret, no instrument detail (BR-PAY-09). I5 slice 8 fix (architect m2): only the PaymentDetail schema has it.',
  });

/**
 * I5 slice 8 fix (architect m2, PAY-03, BR-PAY-09): the staff payment detail (GET .../payments/{paymentId}) is the payment view with
 * the optional gateway block; lists, writes and /me answer the plain payment view, which has no gateway field.
 */
export const PaymentDetailView = z
  .object({ ...PaymentView.shape, gateway: PaymentGatewayView })
  .openapi('PaymentDetail');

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
    paymentDate: LocalDateSchema.openapi({
      description: 'OQ-123: the payment’s own date, display only; the receipt is dated issueDate (the posting day).',
    }),
    watermark: z.enum(['subject_to_realisation', 'cancelled']).nullable().openapi({
      description:
        'BR-PAY-05 / RCT-06: "Subject to Realisation" while provisional (a cheque not cleared), "Cancelled" once cancelled (the number is kept); none when issued.',
    }),
    cancelledCause: z.enum(['cheque_bounced', 'payment_reversed']).nullable().openapi({
      description:
        'I5 slice 5 (RCT-06, OQ-128): why a cancelled receipt was cancelled: a bounced cheque or a reversed payment; null unless cancelled.',
    }),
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

/**
 * I5 slice 8 (PAY-04, PAY-06, BR-PAY-04, API-04): the record screen asks the server how an amount would be allocated over the
 * account's open invoices before it is recorded (oldest due first, then charge-head priority). Read only: nothing is written or
 * held, so the answer may be stale by the time the payment is recorded; the record answer is the one that counts.
 */
export const AllocationPreviewQuery = ReadParamsSchema.extend({
  accountId: UuidV7Schema,
  // I5 slice 8 fix (architect m4, contract-tester D3): digits only before conversion, so 1e3, 0x10 or a padded value is refused.
  amountMinor: z
    .string()
    .regex(/^[1-9][0-9]{0,15}$/, 'must be a positive whole number of paise, digits only')
    .transform((v) => Number(v))
    .pipe(z.number().int().min(1).max(MAX_SAFE_PAISE))
    .openapi({
      type: 'integer',
      description: 'The amount to allocate, integer paise (BR-MNY-01), digits only.',
      // Documented as the integer it is; the metadata of a string pipeline types its example as a string.
      example: 150000 as unknown as string,
    }),
  /** I5 slice 8 fix (architect m5): with the date, the answer says whether the payment would wait for approval. */
  mode: RecordModeSchema.optional().openapi({
    description:
      'BR-PAY-07: the mode the payment would be recorded with (with paymentDate, approvalsRequired is answered).',
  }),
  paymentDate: PaymentDaySchema.optional().openapi({
    description: 'BR-PAY-06: the date the payment would be recorded with (with mode, approvalsRequired is answered).',
  }),
})
  .strict()
  .openapi('OfflineAllocationPreviewQuery');

export const AllocationPreviewView = z
  .object({
    accountId: UuidV7Schema,
    amountMinor: z.number().int().min(1).max(MAX_SAFE_PAISE),
    currency: z.literal('INR'),
    invoices: z
      .array(
        z.object({
          invoiceId: UuidV7Schema,
          number: z
            .string()
            .nullable()
            .openapi({ description: 'Display only (ADR-0008).', example: 'INV/2627/000001' }),
          dueDate: LocalDateSchema,
          openMinor: z.number().int().min(0).max(MAX_SAFE_PAISE).openapi({
            description: 'What is open on the invoice now (provisional cheque holds counted, OQ-05).',
          }),
          amountMinor: z
            .number()
            .int()
            .min(0)
            .max(MAX_SAFE_PAISE)
            .openapi({ description: 'The share of this amount.' }),
        }),
      )
      .openapi({ description: 'The open invoices in allocation order; an invoice the amount does not reach shows 0.' }),
    allocatedMinor: z.number().int().min(0).max(MAX_SAFE_PAISE),
    advanceMinor: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_PAISE)
      .openapi({ description: 'What no open invoice takes: it would become advance credit (PAY-06).' }),
    approvalsRequired: z
      .array(z.enum(['cash_limit', 'backdate']))
      .nullable()
      .openapi({
        description:
          'BR-PAY-06 / BR-PAY-07 / OQ-07 (I5 slice 8 fix, additive): the approvals the payment would wait for if recorded now by this user (cash above the front-desk limit, a date beyond the back-dating window); empty when it would post at once; null when the request named no mode or no payment date. The allocation then takes effect on confirmation.',
      }),
  })
  .openapi('OfflineAllocationPreview');
