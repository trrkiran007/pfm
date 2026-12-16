import { z } from '../zod';
import { UuidSchema } from '../common';

/**
 * Payload schemas of the receivables context's outbox events (ADR-0006, CLAUDE.md sections 9 and 10). Identifiers, dates
 * and states only: no names, bank details, tax registrations or document numbers (ADR-0008, ADR-0014). Changes are
 * additive; a breaking change is a new `v<n>`.
 */

const LocalDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a calendar date YYYY-MM-DD')
  .refine((v) => {
    const [y, m, d] = v.split('-').map(Number) as [number, number, number];
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
  }, 'must be a real calendar date');

/** collecting-entity.changed.v1: created, scheduled (a change for the next local day), updated or cancelled (OQ-67). */
export const CollectingEntityChangedPayloadSchema = z.object({
  collectingEntityId: UuidSchema,
  change: z.enum(['created', 'scheduled', 'updated', 'cancelled']),
  effectiveFrom: LocalDate,
  effectiveTo: LocalDate.nullable(),
});
export type CollectingEntityChangedPayload = z.infer<typeof CollectingEntityChangedPayloadSchema>;

export const COLLECTING_ENTITY_CHANGED_V1 = 'receivables.collecting-entity.changed.v1';

/** Money in an event is a digit string of paise, the bookings convention; a round-off line may be negative (BR-MNY-02). */
const Paise = z.string().regex(/^\d+$/, 'must be a non-negative integer in paise');
const SignedPaise = z.string().regex(/^-?\d+$/, 'must be an integer in paise');

/** invoice.posted.v1 (BIL-07, BIL-08): ids, dates, paise and the state. No number, name or tax identifier (ADR-0008). */
export const InvoicePostedPayloadSchema = z.object({
  invoiceId: UuidSchema,
  accountId: UuidSchema,
  collectingEntityId: UuidSchema,
  issueDate: LocalDate,
  dueDate: LocalDate,
  subtotalMinor: Paise,
  taxMinor: Paise,
  roundOffMinor: SignedPaise,
  totalMinor: Paise,
  state: z.literal('posted'),
  // M3 (additive on v1): the source of the invoice, and the credit the posting applied and the amount still due.
  source: z.enum(['ad_hoc', 'recurring', 'opening']).optional(),
  creditAppliedMinor: Paise.optional(),
  amountDueMinor: Paise.optional(),
  // I6 slice 4 fix F11 (owner ruling R19, OQ-260; additive): the booking of a booking invoice. The source enum stays frozen.
  bookingId: UuidSchema.optional(),
});
export type InvoicePostedPayload = z.infer<typeof InvoicePostedPayloadSchema>;

/** invoice.cancelled.v1 (BIL-10): the total that was reversed and the state. The reason is free text and never travels. */
export const InvoiceCancelledPayloadSchema = z.object({
  invoiceId: UuidSchema,
  accountId: UuidSchema,
  totalMinor: Paise,
  state: z.literal('cancelled'),
});
export type InvoiceCancelledPayload = z.infer<typeof InvoiceCancelledPayloadSchema>;

/**
 * invoice.settlement-changed.v1 (M3, OQ-62, ADR-0011 addendum B): an invoice's settlement moved without being cancelled or
 * posted. I4 emits it for a credit reversal; I5 reuses it for payments. Ids, paise and the new state only.
 */
export const InvoiceSettlementChangedPayloadSchema = z.object({
  invoiceId: UuidSchema,
  accountId: UuidSchema,
  state: z.enum(['posted', 'partially_paid', 'paid']),
  cause: z.literal('credit_reversal'),
  amountPaidMinor: Paise,
  amountDueMinor: Paise,
});
export type InvoiceSettlementChangedPayload = z.infer<typeof InvoiceSettlementChangedPayloadSchema>;

export const INVOICE_SETTLEMENT_CHANGED_V1 = 'receivables.invoice.settlement-changed.v1';

/** I4 slice 5 (BIL-05): the run is accepted for posting (internal to the worker; ids, dates only). */
export const RunPostRequestedPayloadSchema = z.object({
  runId: UuidSchema,
  requestedBy: UuidSchema,
  issueDate: LocalDate,
  dueDate: LocalDate,
});

/** I4 slice 5 (BIL-05, D3): the run is posted. Counts and paise as digit strings; the dates are the issue and due dates. */
export const RunPostedPayloadSchema = z.object({
  runId: UuidSchema,
  kind: z.enum(['recurring', 'ad_hoc']),
  periodStart: LocalDate.nullable(),
  periodEnd: LocalDate.nullable(),
  issueDate: LocalDate,
  dueDate: LocalDate,
  postedCount: z.string().regex(/^\d+$/),
  skippedCount: z.string().regex(/^\d+$/),
  exceptionCount: z.string().regex(/^\d+$/),
  totalMinor: z.string().regex(/^\d+$/),
});
export type RunPostedPayload = z.infer<typeof RunPostedPayloadSchema>;

/** I4 slice 5 (BIL-05, D3): the run failed; the stable code of the refusal (ids and codes only). */
export const RunFailedPayloadSchema = z.object({
  runId: UuidSchema,
  kind: z.enum(['recurring', 'ad_hoc']),
  failureCode: z.string().min(1).max(64),
});
export type RunFailedPayload = z.infer<typeof RunFailedPayloadSchema>;

/** I4 slice 5 (D3): a run awaits approval (Slice 6 emits it; the schema is registered now). */
export const RunAwaitingApprovalPayloadSchema = z.object({
  runId: UuidSchema,
  kind: z.enum(['recurring', 'ad_hoc']),
  periodStart: LocalDate.nullable(),
  periodEnd: LocalDate.nullable(),
});
export type RunAwaitingApprovalPayload = z.infer<typeof RunAwaitingApprovalPayloadSchema>;

export const RUN_POST_REQUESTED_V1 = 'receivables.invoice-run.post-requested.v1';
export const RUN_AWAITING_APPROVAL_V1 = 'receivables.invoice-run.awaiting-approval.v1';
export const RUN_POSTED_V1 = 'receivables.invoice-run.posted.v1';
export const RUN_FAILED_V1 = 'receivables.invoice-run.failed.v1';

export const INVOICE_POSTED_V1 = 'receivables.invoice.posted.v1';
export const INVOICE_CANCELLED_V1 = 'receivables.invoice.cancelled.v1';

/** Every receivables event type with its payload schema; the worker parses each payload before a consumer acts on it. */
export const RECEIVABLES_EVENT_SCHEMAS = {
  [COLLECTING_ENTITY_CHANGED_V1]: CollectingEntityChangedPayloadSchema,
  [INVOICE_POSTED_V1]: InvoicePostedPayloadSchema,
  [INVOICE_CANCELLED_V1]: InvoiceCancelledPayloadSchema,
  [INVOICE_SETTLEMENT_CHANGED_V1]: InvoiceSettlementChangedPayloadSchema,
} as const;

/** I4 slice 5 (BIL-05): the run events, registered apart from the committed receivables list (ADR-0006). */
export const RUN_EVENT_SCHEMAS = {
  [RUN_POST_REQUESTED_V1]: RunPostRequestedPayloadSchema,
  [RUN_AWAITING_APPROVAL_V1]: RunAwaitingApprovalPayloadSchema,
  [RUN_POSTED_V1]: RunPostedPayloadSchema,
  [RUN_FAILED_V1]: RunFailedPayloadSchema,
} as const;

/** I4 slice 7 (BIL-13): a statement export was requested; the worker renders it (ADR-0006). Ids and dates only. */
export const STATEMENT_REQUESTED_V1 = 'receivables.statement.requested.v1';

export const StatementRequestedPayloadSchema = z
  .object({
    statementExportId: UuidSchema,
    accountId: UuidSchema,
    periodFrom: LocalDate,
    periodTo: LocalDate,
  })
  .strict();
export type StatementRequestedPayload = z.infer<typeof StatementRequestedPayloadSchema>;

/** The statement events, registered apart from the committed receivables list (as the run events are). */
export const STATEMENT_EVENT_SCHEMAS = {
  [STATEMENT_REQUESTED_V1]: StatementRequestedPayloadSchema,
} as const;

/**
 * I5 slice 2 (PAY-04, RCT-01, BR-PAY-08): a payment posted and its receipt issued. Ids, dates, modes, states and paise as digit
 * strings only; never a receipt number, a name, a reference or a token. Registered apart from the committed lists, as the run and
 * statement events are. I6's paid-booking saga consumes `payment.succeeded.v1` unchanged.
 */
export const PAYMENT_SUCCEEDED_V1 = 'receivables.payment.succeeded.v1';
export const RECEIPT_ISSUED_V1 = 'receivables.receipt.issued.v1';

const Digits = z.string().regex(/^\d+$/);

// F10: strict, so a payload carrying a receipt number, a token or a name is refused rather than silently carried or stripped.
export const PaymentSucceededPayloadSchema = z
  .object({
    paymentId: UuidSchema,
    accountId: UuidSchema,
    collectingEntityId: UuidSchema,
    channel: z.enum(['offline', 'online']),
    mode: z.enum(['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online']),
    paymentDate: LocalDate,
    amountMinor: Digits,
    allocatedMinor: Digits,
    advanceMinor: Digits,
    allocations: z.array(
      z.object({ invoiceId: UuidSchema, amountMinor: Digits, state: z.enum(['partially_paid', 'paid']) }).strict(),
    ),
    receiptId: UuidSchema,
    // OQ-128 (settled before the i5 tag): a cheque whose money took effect at received (credit on receipt) is
    // subject_to_realisation; its consumers also handle cheque.bounced.v1 as the compensation. Everything else is final.
    realisation: z.enum(['final', 'subject_to_realisation']),
    // ADR-0015 addendum F: the posting day (the ledger business date); paymentDate is the display date.
    postedOn: LocalDate,
    // I5 slice 4 fix (OQ-147, additive): what an online payment is for and the booking it pays (I6).
    purpose: z.enum(['invoices', 'booking']).optional(),
    bookingId: UuidSchema.optional(),
    // I6 slice 4 (OQ-142, OQ-216, additive): a capture posted straight to advance credit and flagged for review; a booking is
    // never confirmed by it.
    captureReview: z.enum(['amount_mismatch', 'second_capture']).optional(),
  })
  .strict();
export type PaymentSucceededPayload = z.infer<typeof PaymentSucceededPayloadSchema>;

export const ReceiptIssuedPayloadSchema = z
  .object({
    receiptId: UuidSchema,
    paymentId: UuidSchema,
    accountId: UuidSchema,
    state: z.enum(['issued', 'provisional']),
    amountMinor: Digits,
    issueDate: LocalDate,
    // OQ-128: a cheque's receipt is issued twice (provisional, then issued) and delivery is unordered: the consumer keeps the
    // highest version it has seen and renders from the row's current state.
    receiptVersion: z.number().int().min(1),
  })
  .strict();
export type ReceiptIssuedPayload = z.infer<typeof ReceiptIssuedPayloadSchema>;

/** The payment events (ADR-0006), registered apart from the committed receivables list. */
export const PAYMENT_EVENT_SCHEMAS = {
  [PAYMENT_SUCCEEDED_V1]: PaymentSucceededPayloadSchema,
  [RECEIPT_ISSUED_V1]: ReceiptIssuedPayloadSchema,
} as const;

/**
 * I5 slice 3 (PAY-05, RCT-06, E2E-04): a cheque bounced (its allocations reversed, invoices reopened, its lot reversed when the
 * money had taken effect) and its receipt cancelled keeping its number. Ids, dates, states and digit-string paise only; never a
 * receipt or cheque number, a bank, the bounce reason or a name. Strict, registered apart from the payment events.
 */
export const CHEQUE_BOUNCED_V1 = 'receivables.cheque.bounced.v1';
export const RECEIPT_CANCELLED_V1 = 'receivables.receipt.cancelled.v1';

export const ChequeBouncedPayloadSchema = z
  .object({
    paymentId: UuidSchema,
    accountId: UuidSchema,
    collectingEntityId: UuidSchema,
    bouncedOn: LocalDate,
    amountMinor: Digits,
    moneyReversed: z.boolean(),
    reversedMinor: Digits,
    advanceReversedMinor: Digits,
    invoices: z.array(
      z.object({ invoiceId: UuidSchema, amountMinor: Digits, state: z.enum(['posted', 'partially_paid']) }).strict(),
    ),
    receiptId: UuidSchema,
    bounceChargeInvoiceId: UuidSchema.nullable(),
    // OQ-126: the credit of the cheque's lot that later invoices had used, reversed before the lot, and those invoices.
    creditReversedMinor: Digits,
    creditInvoices: z.array(
      z.object({ invoiceId: UuidSchema, amountMinor: Digits, state: z.enum(['posted', 'partially_paid']) }).strict(),
    ),
  })
  .strict();
export type ChequeBouncedPayload = z.infer<typeof ChequeBouncedPayloadSchema>;

export const ReceiptCancelledPayloadSchema = z
  .object({
    receiptId: UuidSchema,
    paymentId: UuidSchema,
    accountId: UuidSchema,
    state: z.literal('cancelled'),
    amountMinor: Digits,
    cancelledOn: LocalDate,
    // OQ-128: a bounced cheque (slice 3) or a reversed payment (slice 5).
    cause: z.enum(['cheque_bounced', 'payment_reversed']),
    receiptVersion: z.number().int().min(1),
  })
  .strict();

/**
 * OQ-127 / OQ-133 (NFR-13): a bounce committed without its configured bounce charge: skipped under its label, or not postable
 * (the posting's error code). The alert of that case; ids, the outcome and a stable code only.
 */
export const CHEQUE_BOUNCE_CHARGE_SKIPPED_V1 = 'receivables.cheque.bounce-charge-skipped.v1';

export const ChequeBounceChargeSkippedPayloadSchema = z
  .object({
    paymentId: UuidSchema,
    accountId: UuidSchema,
    outcome: z.enum([
      'charge_head_inactive',
      'unit_not_billable',
      'member_archived',
      'party_mismatch',
      'charge_not_postable',
    ]),
    errorCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{1,63}$/)
      .nullable(),
  })
  .strict();
export type ChequeBounceChargeSkippedPayload = z.infer<typeof ChequeBounceChargeSkippedPayloadSchema>;
export type ReceiptCancelledPayload = z.infer<typeof ReceiptCancelledPayloadSchema>;

/**
 * I5 slice 4 (PAY-03, NFR-13): an online payment the gateway reported failed (`initiated` -> `failed`). Ids, the property-local
 * day and digit-string paise only; never a gateway error text, an instrument detail or a name. Strict.
 */
export const PAYMENT_FAILED_V1 = 'receivables.payment.failed.v1';

export const PaymentFailedPayloadSchema = z
  .object({
    paymentId: UuidSchema,
    accountId: UuidSchema,
    collectingEntityId: UuidSchema,
    channel: z.literal('online'),
    amountMinor: Digits,
    failedOn: LocalDate,
  })
  .strict();
export type PaymentFailedPayload = z.infer<typeof PaymentFailedPayloadSchema>;

/**
 * I5 slice 4 fix (OQ-143, ADR-0016): a verified webhook event was stored; the worker's consumer applies it when the inline
 * application did not (the backstop). Ids only. Strict.
 */
export const GATEWAY_EVENT_RECEIVED_V1 = 'receivables.gateway-event.received.v1';

export const GatewayEventReceivedPayloadSchema = z
  .object({ gatewayEventRowId: UuidSchema, credentialId: UuidSchema })
  .strict();
export type GatewayEventReceivedPayload = z.infer<typeof GatewayEventReceivedPayloadSchema>;

/** I5 slice 4 fix: the gateway event of the webhook's backstop (ADR-0006), registered apart from the committed lists. */
export const GATEWAY_EVENT_SCHEMAS = {
  [GATEWAY_EVENT_RECEIVED_V1]: GatewayEventReceivedPayloadSchema,
} as const;

/**
 * I5 slice 5 (PAY-07, RCT-06, OQ-126, OQ-128): a payment reversed under an approved request: what the reversal did (the credit
 * its lot gave later invoices first, then its allocations and its lot), ids, dates, states and digit-string paise only; never a
 * reason, a receipt number, a bank or a name. The receipt and payment versions let an unordered consumer keep the latest. An
 * online reversal moves only our books (no gateway refund, PAY-13 is R1). Strict.
 */
export const PAYMENT_REVERSED_V1 = 'receivables.payment.reversed.v1';

const ReopenedLine = z
  .object({ invoiceId: UuidSchema, amountMinor: Digits, state: z.enum(['posted', 'partially_paid']) })
  .strict();

export const PaymentReversedPayloadSchema = z
  .object({
    paymentId: UuidSchema,
    accountId: UuidSchema,
    collectingEntityId: UuidSchema,
    channel: z.enum(['offline', 'online']),
    mode: z.enum(['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online']),
    requestId: UuidSchema,
    reversedOn: LocalDate,
    amountMinor: Digits,
    reversedMinor: Digits,
    advanceReversedMinor: Digits,
    invoices: z.array(ReopenedLine),
    creditReversedMinor: Digits,
    creditInvoices: z.array(ReopenedLine),
    receiptId: UuidSchema,
    receiptVersion: z.number().int().min(1),
    paymentVersion: z.number().int().min(1),
    // I5 slice 5 fix (OQ-157, additive): what the payment was for and the booking it paid, named as in payment.succeeded.v1.
    purpose: z.enum(['invoices', 'booking']).optional(),
    bookingId: UuidSchema.optional(),
  })
  .strict();
export type PaymentReversedPayload = z.infer<typeof PaymentReversedPayloadSchema>;

/**
 * I7 slice 5 (OQ-332, BR-PAY-06, BR-PAY-07; additive): an offline payment was recorded `pending_confirmation` and waits for staff
 * to confirm it. Written in the transaction that records the payment. Ids, the mode, digit-string paise, the payment date and the
 * approvals it needs; never a reference, a bank, a name or a number. Strict.
 */
export const PAYMENT_CONFIRMATION_REQUESTED_V1 = 'receivables.payment.confirmation-requested.v1';

export const PaymentConfirmationRequestedPayloadSchema = z
  .object({
    paymentId: UuidSchema,
    accountId: UuidSchema,
    mode: z.enum(['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft', 'online']),
    amountMinor: Digits,
    paymentDate: LocalDate,
    approvals: z
      .array(z.enum(['cash_limit', 'backdate']))
      .min(1)
      .max(2),
  })
  .strict();
export type PaymentConfirmationRequestedPayload = z.infer<typeof PaymentConfirmationRequestedPayloadSchema>;

/**
 * I7 slice 5 (OQ-332, PAY-07; additive): a reversal of a payment was requested and waits for a decision. Written in the
 * transaction that stores the request. Ids and digit-string paise only; never the reason (free text). Strict.
 */
export const PAYMENT_REVERSAL_REQUESTED_V1 = 'receivables.payment.reversal-requested.v1';

export const PaymentReversalRequestedPayloadSchema = z
  .object({
    paymentId: UuidSchema,
    requestId: UuidSchema,
    accountId: UuidSchema,
    amountMinor: Digits,
  })
  .strict();
export type PaymentReversalRequestedPayload = z.infer<typeof PaymentReversalRequestedPayloadSchema>;

/** I7 slice 5: the staff payment events (ADR-0006), registered apart from the committed lists. */
export const STAFF_PAYMENT_EVENT_SCHEMAS = {
  [PAYMENT_CONFIRMATION_REQUESTED_V1]: PaymentConfirmationRequestedPayloadSchema,
  [PAYMENT_REVERSAL_REQUESTED_V1]: PaymentReversalRequestedPayloadSchema,
} as const;

/** I5 slice 5: the reversal events (ADR-0006), registered apart from the committed lists. */
export const REVERSAL_EVENT_SCHEMAS = {
  [PAYMENT_REVERSED_V1]: PaymentReversedPayloadSchema,
  [RECEIPT_CANCELLED_V1]: ReceiptCancelledPayloadSchema,
} as const;

/** I5 slice 4: the online payment events (ADR-0006), registered apart from the committed lists. */
export const ONLINE_PAYMENT_EVENT_SCHEMAS = {
  [PAYMENT_FAILED_V1]: PaymentFailedPayloadSchema,
} as const;

/** The cheque events (ADR-0006), registered apart from the committed lists. */
export const CHEQUE_EVENT_SCHEMAS = {
  [CHEQUE_BOUNCED_V1]: ChequeBouncedPayloadSchema,
  [RECEIPT_CANCELLED_V1]: ReceiptCancelledPayloadSchema,
} as const;

/** OQ-127 / OQ-133: the cheque alert events (ADR-0006), registered apart from the committed lists. */
export const CHEQUE_ALERT_EVENT_SCHEMAS = {
  [CHEQUE_BOUNCE_CHARGE_SKIPPED_V1]: ChequeBounceChargeSkippedPayloadSchema,
} as const;

/**
 * OQ-128 / CLAUDE.md section 9: producers and tests parse payloads strictly (the schemas above); a consumer parses leniently,
 * so a key a later additive change brings is ignored at any depth while every field it knows is still checked. A breaking
 * change is a new `v<n>` published alongside the old one for one release.
 */
export function lenientSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (schema instanceof z.ZodObject) {
    const shape = Object.fromEntries(
      Object.entries(schema.shape as Record<string, z.ZodTypeAny>).map(([k, v]) => [k, lenientSchema(v)]),
    );
    return z.object(shape).strip();
  }
  if (schema instanceof z.ZodArray) return z.array(lenientSchema(schema.element as z.ZodTypeAny));
  if (schema instanceof z.ZodNullable) return lenientSchema(schema.unwrap() as z.ZodTypeAny).nullable();
  if (schema instanceof z.ZodOptional) return lenientSchema(schema.unwrap() as z.ZodTypeAny).optional();
  // I6 slice 0 fix (OQ-128): a strict object with payload refines (the paid-booking events) is relaxed inside and keeps its
  // refines; an effect over anything else (a refined string, a date) is returned unchanged, as before.
  if (schema instanceof z.ZodEffects) {
    const inner = schema.innerType() as z.ZodTypeAny;
    const relaxed = lenientSchema(inner);
    return relaxed === inner ? schema : new z.ZodEffects({ ...schema._def, schema: relaxed });
  }
  return schema;
}

/** OQ-128: a consumer's parse of an event payload: unknown keys ignored, known fields checked. */
export function parseEventPayloadLeniently<S extends z.ZodTypeAny>(
  schema: S,
  payload: unknown,
): z.SafeParseReturnType<unknown, z.infer<S>> {
  return lenientSchema(schema).safeParse(payload) as z.SafeParseReturnType<unknown, z.infer<S>>;
}
