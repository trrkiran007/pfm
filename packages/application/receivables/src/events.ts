import type { ReceiptState } from '@propsquare/domain-receivables';
import type { PaymentRow } from './ports';

/** Event types of the receivables context (ADR-0006, CLAUDE.md section 9). Payloads carry ids, dates and states only. */
export const COLLECTING_ENTITY_CHANGED = 'receivables.collecting-entity.changed.v1';

/** Change kinds carried by `collecting-entity.changed.v1`. */
export type CollectingEntityChange = 'created' | 'scheduled' | 'updated' | 'cancelled';

export interface CollectingEntityChangedPayload extends Record<string, unknown> {
  readonly collectingEntityId: string;
  readonly change: CollectingEntityChange;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
}

/** Invoice events (CLAUDE.md section 9): ids, dates, paise and states only; never a number, a name or a tax identifier. */
export const INVOICE_POSTED = 'receivables.invoice.posted.v1';
export const INVOICE_CANCELLED = 'receivables.invoice.cancelled.v1';
/** M3 (OQ-62): a settlement moved without a cancel or a post (a credit reversal); I5 reuses it for payments. */
/** I4 slice 5 (BIL-05): the run is accepted for posting; the worker posts its batches (internal, ADR-0006). */
export const INVOICE_RUN_POST_REQUESTED = 'receivables.invoice-run.post-requested.v1';
/** I4 slice 5 (BIL-05, D3): the run is posted (I4.md "Events"); ids, dates, counts and paise as digit strings. */
export const INVOICE_RUN_POSTED = 'receivables.invoice-run.posted.v1';
/** I4 slice 5 (D3, m14): the run failed with a stable code; its unposted items stay ready for a resume. */
export const INVOICE_RUN_FAILED = 'receivables.invoice-run.failed.v1';
/** I4 slice 5 (D3): a run awaits approval; Slice 6's scheduler emits it (the name and schema are fixed now). */
export const INVOICE_RUN_AWAITING_APPROVAL = 'receivables.invoice-run.awaiting-approval.v1';

export const INVOICE_SETTLEMENT_CHANGED = 'receivables.invoice.settlement-changed.v1';

export interface InvoiceSettlementChangedPayload extends Record<string, unknown> {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly state: 'posted' | 'partially_paid' | 'paid';
  readonly cause: 'credit_reversal';
  readonly amountPaidMinor: string;
  readonly amountDueMinor: string;
}

export interface InvoicePostedPayload extends Record<string, unknown> {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  readonly issueDate: string;
  readonly dueDate: string;
  readonly subtotalMinor: string;
  readonly taxMinor: string;
  readonly roundOffMinor: string;
  readonly totalMinor: string;
  readonly state: 'posted';
  /** M3 (additive): where the invoice came from, the credit the posting applied and what is still due. */
  readonly source?: 'ad_hoc' | 'opening' | 'recurring';
  readonly creditAppliedMinor?: string;
  readonly amountDueMinor?: string;
  /** Fix F11 (owner ruling R19, OQ-260; additive): the booking of a booking invoice. */
  readonly bookingId?: string;
}

export interface InvoiceCancelledPayload extends Record<string, unknown> {
  readonly invoiceId: string;
  readonly accountId: string;
  readonly totalMinor: string;
  readonly state: 'cancelled';
}

/** I4 slice 7 (BIL-13): a statement export was requested; the worker renders it. Ids and dates only (CLAUDE.md section 10). */
export const STATEMENT_REQUESTED = 'receivables.statement.requested.v1';

/**
 * I5 slice 2 (PAY-04, RCT-01, BR-PAY-08): a payment posted (offline success now; online and cheque later) and its receipt
 * issued. Ids, dates, modes, states and paise as digit strings only; never a number, a name, a reference or a token.
 * I6's paid-booking saga consumes `payment.succeeded.v1` unchanged.
 */
export const PAYMENT_SUCCEEDED = 'receivables.payment.succeeded.v1';
export const RECEIPT_ISSUED = 'receivables.receipt.issued.v1';

export interface PaymentSucceededPayload extends Record<string, unknown> {
  readonly paymentId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  readonly channel: 'offline' | 'online';
  readonly mode: string;
  readonly paymentDate: string;
  readonly amountMinor: string;
  readonly allocatedMinor: string;
  readonly advanceMinor: string;
  readonly allocations: readonly {
    readonly invoiceId: string;
    readonly amountMinor: string;
    readonly state: 'partially_paid' | 'paid';
  }[];
  readonly receiptId: string;
  /**
   * OQ-128: `subject_to_realisation` for a cheque whose money took effect before it cleared (credit on receipt); `final`
   * otherwise. A consumer of a `subject_to_realisation` payment also handles `cheque.bounced.v1` as its compensation.
   */
  readonly realisation: 'final' | 'subject_to_realisation';
  /** ADR-0015 addendum E / F: the posting day in the property timezone (the ledger business date); `paymentDate` is display. */
  readonly postedOn: string;
  /**
   * I5 slice 4 fix (OQ-147, additive): what an online payment is for (`invoices`; `booking` from I6) and the booking it pays.
   * Absent for offline payments.
   */
  readonly purpose?: 'invoices' | 'booking';
  /** The booking's id (OQ-147's booking reference; F10 forbids a field named for a reference in this event). */
  readonly bookingId?: string;
  /** I6 slice 4 (OQ-142, OQ-216): a capture posted straight to advance credit and flagged for review. */
  readonly captureReview?: 'amount_mismatch' | 'second_capture';
}

/** I6 slice 4 (OQ-212, OQ-213): credit reserved for one booking until Bookings decides (one event per reservation decision). */
export const BOOKING_CREDIT_RESERVED = 'receivables.booking-credit.reserved.v1';

export interface BookingCreditReservedPayload extends Record<string, unknown> {
  readonly reservationId: string;
  readonly bookingId: string;
  readonly accountId: string;
  readonly lots: readonly {
    readonly creditId: string;
    readonly source: 'booking_payment' | 'account_credit';
    readonly paymentId: string | null;
    readonly amountMinor: string;
  }[];
  readonly totalReservedMinor: string;
  readonly reservedOn: string;
}

/** I6 slice 5 (OQ-210): a booking refund credited as a `booking_refund` lot (the deposit release origin is slice 8). */
export const BOOKING_REFUND_CREDITED = 'receivables.booking-refund.credited.v1';

export interface BookingRefundCreditedPayload extends Record<string, unknown> {
  readonly bookingId: string;
  readonly accountId: string;
  readonly invoiceId: string | null;
  readonly creditId: string;
  readonly origin: 'booking_refund' | 'deposit_release';
  readonly requestedMinor: string;
  readonly creditedMinor: string;
  readonly appliedMinor: string;
  readonly creditedOn: string;
}

export interface ReceiptIssuedPayload extends Record<string, unknown> {
  readonly receiptId: string;
  readonly paymentId: string;
  readonly accountId: string;
  readonly state: 'issued' | 'provisional';
  readonly amountMinor: string;
  readonly issueDate: string;
  /** OQ-128: the receipt row's version after this change; a consumer drops a version older than one it has seen. */
  readonly receiptVersion: number;
}

/**
 * I5 slice 3 (PAY-05, RCT-06, E2E-04): a cheque bounced and its receipt was cancelled (the number kept). Ids, dates, states and
 * paise as digit strings only; never a receipt number, a cheque number, a bank, a reason or a name.
 */
export const CHEQUE_BOUNCED = 'receivables.cheque.bounced.v1';
/** I5 slice 5 (PAY-07): a payment reversed under approval (an online one in our books only; a gateway refund is PAY-13, R1). */
export const PAYMENT_REVERSED = 'receivables.payment.reversed.v1';
export const RECEIPT_CANCELLED = 'receivables.receipt.cancelled.v1';

export interface ChequeBouncedPayload extends Record<string, unknown> {
  readonly paymentId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  /** The property-local day the bank returned the cheque, as staff recorded it. */
  readonly bouncedOn: string;
  readonly amountMinor: string;
  /** OQ-05: whether the cheque's money had taken effect (credit on receipt) and was reversed. */
  readonly moneyReversed: boolean;
  /** The allocations reversed and the advance lot reversed, paise. */
  readonly reversedMinor: string;
  readonly advanceReversedMinor: string;
  readonly invoices: readonly {
    readonly invoiceId: string;
    readonly amountMinor: string;
    readonly state: 'posted' | 'partially_paid';
  }[];
  readonly receiptId: string;
  /** OQ-103: the ad-hoc invoice of the bounce charge, when one was raised. */
  readonly bounceChargeInvoiceId: string | null;
  /** OQ-126: the credit of the cheque's lot that later invoices had used, reversed before the lot, paise. */
  readonly creditReversedMinor: string;
  /** OQ-126: the invoices that credit had paid, as the bounce left them. */
  readonly creditInvoices: readonly {
    readonly invoiceId: string;
    readonly amountMinor: string;
    readonly state: 'posted' | 'partially_paid';
  }[];
}

/**
 * I5 slice 5 (PAY-07, RCT-06, OQ-126, OQ-128): what a reversal did, ids, dates, states and digit-string paise only (never a
 * reason, a number or a name). The credit the payment's lot gave later invoices is reversed first, then its allocations and its
 * lot; the receipt is cancelled keeping its number. The versions let an unordered consumer keep the latest.
 */
export interface PaymentReversedPayload extends Record<string, unknown> {
  readonly paymentId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  readonly channel: 'offline' | 'online';
  /** Architect F7: the payment's mode, typed as the contract's enum. */
  readonly mode: PaymentRow['mode'];
  readonly requestId: string;
  /** The posting day in the property timezone (the ledger business date). */
  readonly reversedOn: string;
  readonly amountMinor: string;
  readonly reversedMinor: string;
  readonly advanceReversedMinor: string;
  readonly invoices: readonly {
    readonly invoiceId: string;
    readonly amountMinor: string;
    readonly state: 'posted' | 'partially_paid';
  }[];
  readonly creditReversedMinor: string;
  readonly creditInvoices: readonly {
    readonly invoiceId: string;
    readonly amountMinor: string;
    readonly state: 'posted' | 'partially_paid';
  }[];
  readonly receiptId: string;
  readonly receiptVersion: number;
  readonly paymentVersion: number;
  /** OQ-157 (additive): what the payment was for (`invoices`; `booking` from I6), as `payment.succeeded.v1`. */
  readonly purpose?: 'invoices' | 'booking';
  /** OQ-157: the booking it paid (the booking reference; named bookingId as in `payment.succeeded.v1`). */
  readonly bookingId?: string;
}

export interface ReceiptCancelledPayload extends Record<string, unknown> {
  readonly receiptId: string;
  readonly paymentId: string;
  readonly accountId: string;
  readonly state: 'cancelled';
  readonly amountMinor: string;
  /** The property-local day of the cancellation (the posting day, ADR-0015 addendum E). */
  readonly cancelledOn: string;
  /** OQ-128: a bounced cheque (slice 3) or a reversed payment (slice 5). */
  readonly cause: 'cheque_bounced' | 'payment_reversed';
  /** OQ-128: the receipt row's version after the cancellation. */
  readonly receiptVersion: number;
}

/**
 * OQ-127 / OQ-133 (NFR-13 alert): a bounce committed without its configured bounce charge (skipped or not postable). Ids, the
 * stable outcome and, when the posting refused, its error code only; never an amount of the charge, a name or the reason.
 */
export const CHEQUE_BOUNCE_CHARGE_SKIPPED = 'receivables.cheque.bounce-charge-skipped.v1';

export interface ChequeBounceChargeSkippedPayload extends Record<string, unknown> {
  readonly paymentId: string;
  readonly accountId: string;
  readonly outcome:
    'charge_head_inactive' | 'unit_not_billable' | 'member_archived' | 'party_mismatch' | 'charge_not_postable';
  readonly errorCode: string | null;
}

/**
 * I5 slice 4 (PAY-03, NFR-13): an online payment the gateway reported failed (`initiated` -> `failed`). Ids, the property-local
 * day and paise as digit strings only; never a gateway error text, an instrument detail or a name.
 */
export const PAYMENT_FAILED = 'receivables.payment.failed.v1';

export interface PaymentFailedPayload extends Record<string, unknown> {
  readonly paymentId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  readonly channel: 'online';
  readonly amountMinor: string;
  /** The property-local day the failure was applied. */
  readonly failedOn: string;
}

/**
 * I5 slice 4 fix (OQ-143, ADR-0016): a verified webhook event was stored. Written in the transaction that stores it, so the worker's
 * consumer applies it when the inline application did not (the backstop, retried and dead-lettered). Ids only.
 */
export const GATEWAY_EVENT_RECEIVED = 'receivables.gateway-event.received.v1';

export interface GatewayEventReceivedPayload extends Record<string, unknown> {
  readonly gatewayEventRowId: string;
  readonly credentialId: string;
}

/** RCT-05: written when a receipt version is rendered; the notifier delivers it to the payer (ADR-0006, no dual write). */
export const RECEIPT_RENDERED = 'receivables.receipt.rendered.v1';

export interface ReceiptRenderedPayload extends Record<string, unknown> {
  readonly receiptId: string;
  readonly paymentId: string;
  readonly accountId: string;
  readonly state: ReceiptState;
  readonly receiptVersion: number;
  readonly templateVersion: number | null;
}

/**
 * I5 slice 9 (RCT-07): staff asked for a duplicate copy of a receipt (a re-print, or a re-send to the payer). Written in the
 * request's transaction; the render queue renders the copy from the persisted facts (ADR-0006, no dual write). Ids only.
 */
export const RECEIPT_REPRINT_REQUESTED = 'receivables.receipt.reprint-requested.v1';

export interface ReceiptReprintRequestedPayload extends Record<string, unknown> {
  readonly reprintId: string;
  readonly receiptId: string;
  readonly kind: 'print' | 'resend';
}

/** I5 slice 9 (RCT-07): a duplicate copy was rendered under its own key; the notifier delivers a re-send to the payer. Ids only. */
export const RECEIPT_REPRINT_RENDERED = 'receivables.receipt.reprint-rendered.v1';

export interface ReceiptReprintRenderedPayload extends Record<string, unknown> {
  readonly reprintId: string;
  readonly receiptId: string;
  readonly kind: 'print' | 'resend';
}

/**
 * I7 slice 5 (OQ-332, BR-PAY-06, BR-PAY-07; additive): an offline payment was recorded `pending_confirmation` (front-desk cash
 * above the limit, or back-dated beyond the configured days) and waits for staff to confirm it. Written in the transaction that
 * records the payment; the receivables catalogue notifier tells the staff who may confirm it. Ids, the payment date, the
 * approvals it needs and digit-string paise only; never a reference, a bank, a name or a number.
 */
export const PAYMENT_CONFIRMATION_REQUESTED = 'receivables.payment.confirmation-requested.v1';

export interface PaymentConfirmationRequestedPayload extends Record<string, unknown> {
  readonly paymentId: string;
  readonly accountId: string;
  readonly mode: PaymentRow['mode'];
  readonly amountMinor: string;
  readonly paymentDate: string;
  readonly approvals: readonly ('cash_limit' | 'backdate')[];
}

/**
 * I7 slice 5 (OQ-332, PAY-07; additive): a reversal of a payment was requested and waits for a decision. Written in the
 * transaction that stores the request; the receivables catalogue notifier tells the staff who may decide it. Ids and paise only;
 * never the reason (free text).
 */
export const PAYMENT_REVERSAL_REQUESTED = 'receivables.payment.reversal-requested.v1';

export interface PaymentReversalRequestedPayload extends Record<string, unknown> {
  readonly paymentId: string;
  readonly requestId: string;
  readonly accountId: string;
  readonly amountMinor: string;
}
