import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  must,
  type IdempotentResponse,
  type Page,
  type PageRequest,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  captureMethodReview,
  allocate,
  inAllocationOrder,
  approvalsSatisfied,
  chequeDuplicateKeyOf,
  chequeStepEffects,
  decidableApprovals,
  DEFAULT_PAYMENT_SETTINGS,
  financialYearCode,
  firstFreeReceiptPrefix,
  formatNumber,
  isChequeNumber,
  paymentDecisionTransition,
  paymentMoneyInEffect,
  planOfflinePayment,
  plannedRecorderRole,
  RECEIPT_SERIES,
  readsBounceParty,
  receiptCancelCause,
  receiptWatermark,
  reversalDecision,
  reversalRequestable,
  reversalTransition,
  ReceivablesErrorCodes,
  paidMeanwhileSplit,
  requireReason,
  seriesStartYear,
  validateManualAllocation,
  type AllocationResult,
  type ApprovalKind,
  type ReceiptCancelCause,
  type ReceiptWatermark,
} from '@propsquare/domain-receivables';
import {
  authorize,
  coveringGrants,
  daysBetween,
  domainError,
  err,
  financialYearOf,
  isLocalDate,
  localDateInZone,
  ok,
  type Actor,
  type DomainError,
  type LocalDate,
  type Permission,
  type TenantRole,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict, type Entered } from './access';
import { changeChequeStatus, chequeBillingParty, type ChequeStatusInput } from './cheque-posting';
import type { ConsumerFactsPort } from './consumer-documents';
import { canViewAccount } from './consumer-access';
import { toMinor } from './dto';
import {
  PAYMENT_CONFIRMATION_REQUESTED,
  PAYMENT_REVERSAL_REQUESTED,
  PAYMENT_SUCCEEDED,
  RECEIPT_ISSUED,
  type PaymentConfirmationRequestedPayload,
  type PaymentReversalRequestedPayload,
  type ReceiptIssuedPayload,
} from './events';
import { allocationInvoiceOf, liveAllocationRows, succeededPayload, writeEffectiveMoney } from './payment-money';
import { enterReversalGate, postReversal } from './payment-reversal';
import type { RefundDebt } from './cheque-posting';

import { NUMBER_LOOKUPS_PER_MINUTE, numberBudgetKey } from './invoices';
import { enterPostingGate, type PostingContext, type PostingGate } from './posting';
import type {
  AccountRow,
  ChequeStatusChangeRow,
  CollectingEntityRow,
  ManualAllocation,
  NumberSeriesRow,
  OfflinePaymentMode,
  PaymentAllocationRow,
  PaymentApprovalRow,
  PaymentFilter,
  PaymentRow,
  R,
  ReceiptFilter,
  ReceiptRow,
  ReceivablesDeps,
  ReceivablesTx,
  GatewayMonitor,
  ReversalRequestRow,
} from './ports';

/** I6 slice 5 fix F1 (OQ-217, NFR-13): a refunded booking invoice a payment reversal left owing (its refund lot was spent). */
export const REFUND_DEBT_ALERT = 'receivables_booking_refund_debt';
/** I6 slice 8 fix F10 (arch m5, NFR-13): a released deposit's credit a payment reversal left owing (its lot was spent). */
export const DEPOSIT_RELEASE_DEBT_ALERT = 'receivables_deposit_release_debt';

export { allocationInvoiceOf } from './payment-money';
export type { ChequeStatusInput } from './cheque-posting';

/**
 * I5 slice 2 (PAY-04, PAY-06, BR-PAY-04, BR-PAY-06, BR-PAY-07, BR-PAY-08, RCT-01, RCT-02, BR-MNY-03 to 05, OQ-07, OQ-71, OQ-102,
 * OQ-105, OQ-106, OQ-114; ADR-0007, ADR-0008, ADR-0011, ADR-0015): offline payments other than cheques, their allocation, the
 * gapless receipt and the approvals that hold a payment in `pending_confirmation`.
 *
 * Posting is one transaction in the ADR-0015 order: the idempotency claim, the posting gate FOR SHARE, the payer's billable
 * account FOR UPDATE, the payment row, the payer's open invoices FOR UPDATE ascending id, then the receipt series row last.
 * A pending payment writes only itself and its approval rows: no allocation, ledger row, advance, number or receipt.
 */

/**
 * ADR-0008 / RCT-08 / OQ-120: a fresh verification token (at least 128 bits from a CSPRNG) for one receipt. The keyed HMAC is
 * kept for verification and a sealed copy (AES-256-GCM under its own purpose key, bound to the receipt id) for the renderer
 * alone, each with the version of its key. The raw token is never stored in clear, logged, returned or put in an event.
 */
export interface ReceiptTokenIssuer {
  /** OQ-159: the token carries the receipt's tenant (encrypted), so the public lookup runs under that tenant's RLS. */
  issue(
    receiptId: string,
    tenantId: string,
  ): Promise<{
    readonly hmac: Uint8Array;
    readonly hmacKeyVersion: number;
    readonly sealed: Uint8Array;
    readonly sealKeyVersion: number;
  }>;
}

/**
 * OQ-120 (F1): the renderer-only read of a receipt's verification token, unsealed, for printing the RCT-08 link and QR
 * (slice 6) and reprints (RCT-07). No use case, response, log or event reads it; null when the receipt is not the scope's.
 */
export interface ReceiptTokenRenderReader {
  tokenForRender(
    scope: { readonly tenantId: string; readonly propertyId: string },
    receiptId: string,
  ): Promise<string | null>;
}

/**
 * OQ-125 (F11): the key two references are compared by: trimmed and lower-cased; none for cash (exempt) or an empty
 * reference.
 */
export function referenceKeyOf(mode: PaymentRow['mode'], reference: string | null): string | null {
  if (mode === 'cash' || reference === null) return null;
  const key = reference.trim().toLowerCase();
  return key.length > 0 ? key : null;
}

export interface RecordOfflinePaymentInput {
  readonly accountId: string;
  /** PAY-04: every offline mode; a cheque (slice 3) follows the cheque machine and needs its number, date and bank. */
  readonly mode: OfflinePaymentMode;
  readonly amountMinor: bigint;
  readonly paymentDate: LocalDate;
  readonly reference: string | null;
  readonly bankName: string | null;
  /** PAY-06: invoice-level amounts chosen by staff (OQ-114); null or absent allocates oldest due first (BR-PAY-04). */
  readonly allocations?: readonly ManualAllocation[] | null;
  /** I5 slice 3 (PAY-04): the cheque's number and date; required for a cheque, refused for any other mode. */
  readonly chequeNumber?: string | null;
  readonly chequeDate?: LocalDate | null;
  /** I5 slice 3 (OQ-119): a key issued by the instrument upload route for this tenant and property. */
  readonly instrumentUploadKey?: string | null;
}

/**
 * OQ-119 / API-07: the object key of an instrument photo: the context, the tenant, the property and a server-made UUID only
 * (never a file name or a number, ADR-0008).
 */
export const instrumentUploadKeyOf = (tenantId: string, propertyId: string, id: string): string =>
  `receivables/${tenantId}/${propertyId}/instruments/${id}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** OQ-119: the upload id of a key made for this tenant and property, or null for any other string. */
export function parseInstrumentUploadKey(key: unknown, tenantId: string, propertyId: string): string | null {
  if (typeof key !== 'string') return null;
  const prefix = instrumentUploadKeyOf(tenantId, propertyId, '');
  if (!key.startsWith(prefix)) return null;
  const id = key.slice(prefix.length);
  return UUID_RE.test(id) ? id : null;
}

/** OQ-119: the instrument photo types, size and link lifetime (the signed POST enforces them again at the store). */
export const INSTRUMENT_UPLOAD_TYPES = ['image/png', 'image/jpeg', 'application/pdf'] as const;
export const INSTRUMENT_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
const INSTRUMENT_UPLOAD_TTL_SECONDS = 600;
/** Contract-tester gap 4 (API-07): instrument uploads one user may request per hour (the shared limiter). */
export const INSTRUMENT_UPLOADS_PER_HOUR = 60;

/** OQ-119 / API-07: the signed POST of an instrument photo; bound to the object store by the composition root. */
export interface InstrumentUploadSigner {
  presignUpload(input: {
    readonly key: string;
    readonly contentType: string;
    readonly maxBytes: number;
    readonly expiresInSeconds: number;
  }): Promise<{ readonly url: string; readonly fields: Record<string, string>; readonly expiresAt: string }>;
  /**
   * Architect m6 (API-07): the stored object's type and size, or null when nothing is stored under the key. A cheque is
   * recorded with a key only when its object is in the store; without this port every key is refused (fail closed).
   */
  inspectObject?(key: string): Promise<{ readonly contentType: string; readonly sizeBytes: number } | null>;
}

export interface InstrumentUploadDto {
  readonly key: string;
  readonly url: string;
  readonly fields: Record<string, string>;
  readonly expiresAt: string;
  readonly maxBytes: number;
}

export interface DecisionInput {
  readonly version: number;
  /** OQ-07: decide one waiting approval; absent decides every waiting approval the decider may give. */
  readonly kind?: ApprovalKind | undefined;
}

/**
 * Architect M4 (F4): the approver's explicit allocation for the confirmation that posts the payment: oldest due first, or a
 * manual list. It replaces the recorded intent for this posting only (the row keeps what was recorded) and is audited.
 */
export type AllocationOverride = 'oldest_due' | readonly ManualAllocation[];

export interface ConfirmInput extends DecisionInput {
  readonly allocation?: AllocationOverride | undefined;
}

export type RejectInput = DecisionInput & { readonly reason: unknown };

/** I5 slice 5 (PAY-07): a reversal request carries the requester's reason (1 to 500 characters). */
export interface RequestReversalInput {
  readonly reason: unknown;
}

/** I5 slice 5 (PAY-07): a decision names the request's version as last read; a rejection carries its reason. */
export interface DecideReversalInput {
  readonly version: number;
  readonly reason?: unknown;
}

interface IdempotencyKeyInput {
  readonly key: string;
  readonly requestHash: string;
}

// ---------- Views (paise as JSON integers, ids, dates and states; ADR-0008: the number is display data only) ----------

export interface PaymentAllocationDto {
  readonly invoiceId: string;
  readonly amountMinor: number;
  readonly lines: readonly { readonly lineId: string; readonly amountMinor: number }[];
  /**
   * I5 slice 3 (OQ-05): present and true only on a cheque's allocation before clearance (credit on receipt off), which pays
   * nothing yet; an effective allocation keeps the slice 2 shape.
   */
  readonly provisional?: true;
}

/** I5 slice 3 (PAY-05): one step of a cheque's history. */
export interface ChequeStatusDto {
  readonly fromState: PaymentRow['state'] | null;
  readonly toState: PaymentRow['state'];
  readonly statusDate: string;
  readonly reason: string | null;
  readonly bounceChargeOutcome: ChequeStatusChangeRow['bounceChargeOutcome'];
  readonly bounceChargeInvoiceId: string | null;
  readonly by: string | null;
  readonly at: string;
}

/** I5 slice 3 (PAY-04, PAY-05): the cheque fields of a payment and its state history. */
export interface ChequeDto {
  readonly number: string | null;
  readonly date: string | null;
  /** OQ-05: the credit-on-receipt setting fixed when the cheque was received; null while it waits for confirmation. */
  readonly creditOnReceipt: boolean | null;
  readonly history: readonly ChequeStatusDto[];
}

export interface PaymentApprovalDto {
  readonly kind: ApprovalKind;
  readonly decision: 'approved' | 'rejected' | null;
  readonly reason: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
}

/** I5 slice 5 (PAY-07, OQ-07): one reversal request of a payment and its decision. */
export interface ReversalRequestDto {
  readonly id: string;
  readonly state: 'pending' | 'approved' | 'rejected';
  readonly reason: string;
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  /** The decider's reason (a rejection always has one). */
  readonly decisionReason: string | null;
  readonly version: number;
}

export interface ReceiptRefDto {
  readonly id: string;
  /** Display only (ADR-0008). */
  readonly number: string;
  readonly state: ReceiptRow['state'];
}

/** I5 slice 8 (PAY-01, PAY-03): the gateway ids of an online payment, on the staff detail only (BR-PAY-09: ids only). */
export interface PaymentGatewayDto {
  readonly orderId: string | null;
  readonly paymentId: string | null;
  /** I5 slice 9 fix (C1): `method_mismatch` when an order's fee method differs from the captured method (posted as usual). */
  readonly captureReview: 'amount_mismatch' | 'second_capture' | 'method_mismatch' | null;
  /**
   * I5 slice 9 (PAY-09, OQ-08): present only when the payer bore a convenience fee: the fee as its own line, its method and the
   * order amount at the gateway. Never allocated and never advance.
   */
  readonly convenienceFee?: { readonly method: string | null; readonly amountMinor: number };
  readonly orderAmountMinor?: number;
}

/** I5 slice 8 (PAY-06, BR-PAY-04, API-04): the server's allocation of an amount over an account's open invoices, read only. */
export interface AllocationPreviewDto {
  readonly accountId: string;
  readonly amountMinor: number;
  readonly currency: 'INR';
  readonly invoices: ReadonlyArray<{
    readonly invoiceId: string;
    readonly number: string | null;
    readonly dueDate: string;
    readonly openMinor: number;
    readonly amountMinor: number;
  }>;
  readonly allocatedMinor: number;
  readonly advanceMinor: number;
  /**
   * I5 slice 8 fix (architect m5, BR-PAY-06, BR-PAY-07, OQ-07): the approvals the payment would wait for if this user recorded it
   * now with the given mode and date (empty: it would post at once); null when the request named no mode or no date.
   */
  readonly approvalsRequired: ReadonlyArray<'cash_limit' | 'backdate'> | null;
}

export interface PaymentDto {
  readonly id: string;
  readonly propertyId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  readonly channel: PaymentRow['channel'];
  readonly mode: PaymentRow['mode'];
  readonly state: PaymentRow['state'];
  readonly amountMinor: number;
  readonly currency: 'INR';
  readonly paymentDate: string;
  readonly reference: string | null;
  readonly bankName: string | null;
  readonly recordedBy: string | null;
  /** Review m11: the approval limits in force when the payment was recorded. */
  readonly approvalLimits: { readonly cashLimitMinor: number | null; readonly backdateLimitDays: number | null };
  readonly allocatedMinor: number;
  readonly advanceMinor: number;
  readonly allocations: readonly PaymentAllocationDto[];
  readonly approvals: readonly PaymentApprovalDto[];
  /** I5 slice 5 (PAY-07): the reversal requests of the payment and their decisions, oldest first. */
  readonly reversalRequests: readonly ReversalRequestDto[];
  readonly receipt: ReceiptRefDto | null;
  /** I5 slice 3 (PAY-04, PAY-05): the cheque block; null for every other mode. */
  readonly cheque: ChequeDto | null;
  /** I5 slice 3 (OQ-119): the object key of the instrument photo, when one was attached. */
  readonly instrumentUploadKey: string | null;
  readonly postedAt: string | null;
  readonly createdAt: string;
  readonly version: number;
  /**
   * OQ-125 (F11): on a record response only, when this non-cash payment's mode and reference match other payments of the
   * property that were not rejected. A warning: the payment is recorded all the same.
   */
  readonly duplicateReference?: { readonly paymentIds: readonly string[] };
  /**
   * OQ-130: on a record response only, when this cheque's bank and number (normalised) match other cheques of the property
   * that were not rejected (bounced included). A warning: the cheque is recorded all the same.
   */
  readonly duplicateCheque?: { readonly paymentIds: readonly string[] };
  /** I5 slice 8 (PAY-03): on the staff detail only; null offline. */
  readonly gateway?: PaymentGatewayDto | null;
}

/**
 * Architect m7 (F11): what a keyed payment write stores as its first answer: ids only. The body is rebuilt from the rows on a
 * replay, so a bounce reason, a bank or a cheque number is never kept in the idempotency table.
 */
interface StoredPaymentAnswer {
  readonly paymentId: string;
  readonly duplicateReference?: readonly string[];
  readonly duplicateCheque?: readonly string[];
}

export interface ReceiptDto {
  readonly id: string;
  readonly propertyId: string;
  readonly paymentId: string;
  readonly accountId: string;
  readonly collectingEntityId: string;
  /** Display only (ADR-0008): never a lookup key. */
  readonly number: string;
  readonly financialYear: number;
  readonly state: ReceiptRow['state'];
  readonly amountMinor: number;
  readonly currency: 'INR';
  readonly issueDate: string;
  readonly issuedAt: string;
  /** OQ-123: the payment's own date, display only. */
  readonly paymentDate: string;
  /** I5 slice 3 (BR-PAY-05, RCT-06): "Subject to Realisation" while provisional, "Cancelled" once cancelled; none issued. */
  readonly watermark: ReceiptWatermark | null;
  /** I5 slice 5 (RCT-06, OQ-128): why a cancelled receipt was cancelled (a bounced cheque or a reversed payment); else none. */
  readonly cancelledCause: ReceiptCancelCause | null;
  readonly version: number;
}

/** BR-ACC-02: what a consumer sees of a payment: no recorder, no approvals, no limits. */
export interface ConsumerPaymentDto {
  readonly id: string;
  readonly propertyId: string;
  readonly accountId: string;
  readonly mode: PaymentRow['mode'];
  readonly state: PaymentRow['state'];
  readonly amountMinor: number;
  readonly currency: 'INR';
  readonly paymentDate: string;
  readonly allocations: readonly PaymentAllocationDto[];
  readonly receipt: ReceiptRefDto | null;
}

const allocationDto = (a: PaymentAllocationRow): PaymentAllocationDto => ({
  invoiceId: a.invoiceId,
  amountMinor: toMinor(a.amountMinor),
  lines: a.lines.map((l) => ({ lineId: l.lineId, amountMinor: toMinor(l.amountMinor) })),
  ...(a.provisional ? { provisional: true as const } : {}),
});

const historyDto = (h: ChequeStatusChangeRow): ChequeStatusDto => ({
  fromState: h.fromState,
  toState: h.toState,
  statusDate: h.statusDate,
  reason: h.reason,
  bounceChargeOutcome: h.bounceChargeOutcome,
  bounceChargeInvoiceId: h.bounceChargeInvoiceId,
  by: h.createdBy,
  at: h.createdAt.toISOString(),
});

/** OQ-05: whether a payment row's money is in effect now (a cheque by its state and credit-on-receipt snapshot). */
const inEffect = (row: PaymentRow): boolean =>
  paymentMoneyInEffect({
    mode: row.mode,
    state: row.state,
    posted: row.postedAt !== null,
    creditOnReceipt: row.creditOnReceipt ?? null,
  });

const approvalDto = (a: PaymentApprovalRow): PaymentApprovalDto => ({
  kind: a.kind,
  decision: a.decision,
  reason: a.reason,
  decidedBy: a.decidedBy,
  decidedAt: a.decidedAt ? a.decidedAt.toISOString() : null,
});

const reversalRequestDto = (r: ReversalRequestRow): ReversalRequestDto => ({
  id: r.id,
  state: r.decision ?? 'pending',
  reason: r.reason,
  requestedBy: r.requestedBy,
  requestedAt: r.requestedAt.toISOString(),
  decidedBy: r.decidedBy,
  decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
  decisionReason: r.decisionReason,
  version: r.version,
});

const receiptRef = (r: ReceiptRow | null): ReceiptRefDto | null =>
  r ? { id: r.id, number: r.number, state: r.state } : null;

/** The API view of a payment with its allocations, approvals and receipt. Never a token or an HMAC (ADR-0008). */
export function paymentView(
  row: PaymentRow,
  rel: {
    readonly allocations: readonly PaymentAllocationRow[];
    readonly approvals: readonly PaymentApprovalRow[];
    readonly receipt: ReceiptRow | null;
    /** I5 slice 3 (PAY-05): the cheque's history, oldest first. */
    readonly history?: readonly ChequeStatusChangeRow[];
    /** I5 slice 5 (PAY-07): the reversal requests, oldest first. */
    readonly reversalRequests?: readonly ReversalRequestRow[];
  },
): PaymentDto {
  // I5 slice 3 (OQ-05, PAY-05): the live allocations only (a reversed one and its reversal are history, append-only); the
  // advance is what the money left over once it took effect.
  const live = liveAllocationRows(rel.allocations);
  const allocated = live.reduce((sum, a) => sum + a.amountMinor, 0n);
  const effective = live.filter((a) => !a.provisional).reduce((sum, a) => sum + a.amountMinor, 0n);
  return {
    id: row.id,
    propertyId: row.propertyId,
    accountId: row.accountId,
    collectingEntityId: row.collectingEntityId,
    channel: row.channel,
    mode: row.mode,
    state: row.state,
    amountMinor: toMinor(row.amountMinor),
    currency: 'INR',
    paymentDate: row.paymentDate,
    reference: row.reference,
    bankName: row.bankName,
    recordedBy: row.recordedBy,
    approvalLimits: {
      cashLimitMinor: row.cashLimitMinor === null ? null : toMinor(row.cashLimitMinor),
      backdateLimitDays: row.backdateLimitDays,
    },
    allocatedMinor: toMinor(allocated),
    advanceMinor: inEffect(row) ? toMinor(row.amountMinor - effective) : 0,
    allocations: live.map(allocationDto),
    approvals: rel.approvals.map(approvalDto),
    reversalRequests: (rel.reversalRequests ?? []).map(reversalRequestDto),
    receipt: receiptRef(rel.receipt),
    cheque:
      row.mode === 'cheque'
        ? {
            number: row.chequeNumber ?? null,
            date: row.chequeDate ?? null,
            creditOnReceipt: row.creditOnReceipt ?? null,
            history: (rel.history ?? []).map(historyDto),
          }
        : null,
    instrumentUploadKey: row.instrumentUploadKey ?? null,
    postedAt: row.postedAt ? row.postedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    version: row.version,
  };
}

export function receiptView(r: ReceiptRow): ReceiptDto {
  return {
    id: r.id,
    propertyId: r.propertyId,
    paymentId: r.paymentId,
    accountId: r.accountId,
    collectingEntityId: r.collectingEntityId,
    number: r.number,
    financialYear: r.financialYear,
    state: r.state,
    amountMinor: toMinor(r.amountMinor),
    currency: 'INR',
    issueDate: r.issueDate,
    issuedAt: r.issuedAt.toISOString(),
    paymentDate: r.paymentDate,
    watermark: receiptWatermark(r.state),
    cancelledCause: receiptCancelCause(r.state, r.paymentState),
    version: r.version,
  };
}

const consumerPaymentView = (
  row: PaymentRow,
  allocations: readonly PaymentAllocationRow[],
  receipt: ReceiptRow | null,
): ConsumerPaymentDto => ({
  id: row.id,
  propertyId: row.propertyId,
  accountId: row.accountId,
  mode: row.mode,
  state: row.state,
  amountMinor: toMinor(row.amountMinor),
  currency: 'INR',
  paymentDate: row.paymentDate,
  allocations: liveAllocationRows(allocations).map(allocationDto),
  receipt: receiptRef(receipt),
});

/**
 * I6 slice 0 (OQ-183): which payment of the consumer's own accounts the single read `GET /me/payments/{id}` shows: every posted
 * payment (the `/me/payments` list's rule) and every online payment in any state, so the checkout return page can show the
 * server's state after a dismissed checkout (`initiated`) or a failed order (`failed`). An offline payment before it posts
 * (`pending_confirmation`, `rejected`) is never shown under /me, as the list never shows it.
 */
export function consumerMaySeePayment(row: Pick<PaymentRow, 'channel' | 'postedAt'>): boolean {
  return row.postedAt !== null || row.channel === 'online';
}

// ---------- Pure helpers ----------

/** Slice 1 note (OQ-105, OQ-106): every role the user holds on the property (tenant-wide roles included). */
export function rolesOnProperty(actor: Actor, tenantId: string, propertyId: string): TenantRole[] {
  return [...new Set(coveringGrants(actor, { tenantId, propertyId }).map((g) => g.role))];
}

const MAX_MINOR = 9_007_199_254_740_991n;
const invalid = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);
const OFFLINE_MODES: readonly OfflinePaymentMode[] = ['cash', 'cheque', 'bank_transfer', 'upi', 'demand_draft'];

/** The shape of a manual allocation list: each invoice once, each amount positive paise; the sum. */
function allocationShape(field: string, list: readonly ManualAllocation[]): DomainError | bigint {
  const seen = new Set<string>();
  let total = 0n;
  for (const a of list) {
    if (seen.has(a.invoiceId)) return invalid(field, 'an invoice is listed more than once');
    seen.add(a.invoiceId);
    if (typeof a.amountMinor !== 'bigint' || a.amountMinor < 1n || a.amountMinor > MAX_MINOR)
      return invalid(field, 'each amount must be a positive whole number of paise');
    total += a.amountMinor;
  }
  return total;
}

/**
 * The checks that need no row: amount, mode, date not in the property-local future, the cheque fields (PAY-04: a cheque carries
 * its number, date and bank; another mode none), the instrument key's scope (OQ-119), manual allocation shape.
 */
function precheck(
  input: RecordOfflinePaymentInput,
  today: LocalDate,
  scope: { readonly tenantId: string; readonly propertyId: string },
): DomainError | null {
  if (typeof input.amountMinor !== 'bigint' || input.amountMinor < 1n || input.amountMinor > MAX_MINOR)
    return invalid('amountMinor', 'must be a positive whole number of paise up to 2^53-1');
  if (!OFFLINE_MODES.includes(input.mode))
    return invalid('mode', 'must be cash, cheque, bank_transfer, upi or demand_draft');
  if (daysBetween(input.paymentDate, today) < 0) return invalid('paymentDate', 'cannot be in the future');
  const chequeNumber = input.chequeNumber ?? null;
  const chequeDate = input.chequeDate ?? null;
  if (input.mode === 'cheque') {
    if (!isChequeNumber(chequeNumber))
      return invalid('chequeNumber', 'a cheque needs its number: 1 to 20 letters, digits or hyphens');
    if (!isLocalDate(chequeDate))
      return invalid('chequeDate', 'a cheque needs its date, a real calendar day YYYY-MM-DD');
    if (input.bankName === null || input.bankName.trim() === '') return invalid('bankName', 'a cheque needs its bank');
  } else {
    if (chequeNumber !== null) return invalid('chequeNumber', 'only a cheque has a cheque number');
    if (chequeDate !== null) return invalid('chequeDate', 'only a cheque has a cheque date');
  }
  const uploadKey = input.instrumentUploadKey ?? null;
  if (uploadKey !== null && parseInstrumentUploadKey(uploadKey, scope.tenantId, scope.propertyId) === null)
    return invalid('instrumentUploadKey', 'must be a key issued by the instrument upload route for this property');
  if (input.allocations) {
    const total = allocationShape('allocations', input.allocations);
    if (typeof total !== 'bigint') return total;
    if (total > input.amountMinor) return invalid('allocations', 'the allocations are more than the payment');
  }
  return null;
}

/** Architect M4: the override's shape before any transaction (an empty manual list is refused; use oldest_due). */
function precheckOverride(allocation: AllocationOverride | undefined): DomainError | null {
  if (allocation === undefined || allocation === 'oldest_due') return null;
  if (!Array.isArray(allocation) || allocation.length === 0)
    return invalid('allocation', 'must be oldest_due or a non-empty list of invoice amounts');
  const total = allocationShape('allocation', allocation);
  return typeof total === 'bigint' ? null : total;
}

/**
 * Architect M4 (F4): a pending payment's manual allocation checked against the payer's open invoices under the account and
 * invoice locks at record time, so an unknown, foreign, closed or over-allocated invoice is a 400 now, not at confirm.
 */
async function validatePendingAllocation(
  tx: ReceivablesTx,
  account: AccountRow,
  amountMinor: bigint,
  requested: readonly ManualAllocation[],
): Promise<void> {
  const open = await tx.payments.openInvoicesOf(account.id);
  const provisional = await tx.payments.provisionalOutstanding(open.map((o) => o.invoice.id));
  const invoices = open.map((o) => allocationInvoiceOf(o.invoice, o.lines, provisional.get(o.invoice.id) ?? 0n));
  must(validateManualAllocation({ amountMinor, invoices, requested }));
}

// ---------- Posting ----------

/** RCT-02 / OQ-01 / OQ-84: the receipt series of the entity for the year: open already, or opened now under the registration lock. */
async function receiptSeriesFor(
  tx: ReceivablesTx,
  ctx: PostingContext,
  entity: CollectingEntityRow,
  startYear: number,
): Promise<NumberSeriesRow> {
  const find = async () =>
    (await tx.series.listForProperty()).filter(
      (r) => r.collectingEntityId === entity.id && r.series === RECEIPT_SERIES,
    );
  const open = (await find()).find((r) => r.financialYear === startYear);
  if (open) return open;
  // ADR-0015 addendum B: the registration lock only when a series must be created, before its row; then read again.
  const holders = await tx.prefixes.lockHolders(entity.taxRegistration);
  const ofEntity = await find();
  const again = ofEntity.find((r) => r.financialYear === startYear);
  if (again) return again;
  const latest = ofEntity.reduce<NumberSeriesRow | null>(
    (best, r) => (best === null || r.financialYear > best.financialYear ? r : best),
    null,
  );
  // OQ-69 / OQ-83: a new receipt series takes the entity's latest receipt prefix, else the first default that no series of
  // the registration holds in that year or carries into it. The database index stays the final guard (409 CONFLICT).
  const taken = new Set<string>();
  for (const h of holders)
    for (const s of h.series)
      if (s.financialYear === startYear || s.financialYear === startYear - 1) taken.add(s.prefix);
  const prefix =
    latest?.prefix ??
    firstFreeReceiptPrefix(taken) ??
    abort(
      appError(AppErrorCodes.CONFLICT, 'No default receipt prefix is free for this registration and year', [
        { field: 'prefix' },
      ]),
    );
  await tx.series.insertIfAbsent({
    id: ctx.ids.next(),
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    collectingEntityId: entity.id,
    series: RECEIPT_SERIES,
    financialYear: startYear,
    taxRegistration: entity.taxRegistration,
    prefix,
    nextNumber: 1,
    startNumber: 1,
    firstUsedAt: null,
    retiredAt: null,
    version: 1,
  });
  const created = (await find()).find((r) => r.financialYear === startYear);
  if (!created) abort(domainError('INVALID_STATE', 'The receipt series of this financial year could not be opened'));
  return created;
}

export interface PostedPayment {
  readonly payment: PaymentRow;
  readonly allocations: readonly PaymentAllocationRow[];
  readonly receipt: ReceiptRow;
}

/**
 * BR-MNY-03 to 05 / BR-PAY-04 / BR-PAY-08 / OQ-71: posts a payment whose account the caller holds FOR UPDATE (after the gate).
 * The open invoices are locked ascending id, allocated (manual or oldest due first), moved through the invoice machine; one
 * ledger row moves dues and advance; a remainder becomes a `payment_overpayment` lot; the receipt takes the next number of the
 * receipt series, locked last; the events leave through the outbox. `onStale` decides how a manual allocation that no longer
 * fits is answered (400 when recording, 409 when a confirmation finds the invoices changed).
 */
export async function postPayment(
  tx: ReceivablesTx,
  ctx: PostingContext,
  gate: PostingGate,
  tokens: ReceiptTokenIssuer,
  payment: PaymentRow,
  account: AccountRow,
  onStale: 'validation' | 'conflict',
  override?: AllocationOverride,
  /**
   * I5 slice 4 (BR-PAY-03): an online payment settles only the invoices its order was created for, as they stand now, oldest due
   * first; what no longer fits (paid, cancelled or held meanwhile) becomes its `payment_overpayment` advance.
   */
  within?: readonly string[],
): Promise<PostedPayment> {
  // OQ-123 / ADR-0015 addendum E: the receipt date, its financial year and the ledger business date are the posting day in
  // the property timezone; payment_date stays a display field on the payment and the receipt.
  const today = gate.today;
  const now = ctx.clock.now();
  // Architect M3 (F3): a payment posts only under the entity it was recorded with (a change is blocked while it waits).
  if (payment.collectingEntityId !== gate.entity.id)
    abort(
      domainError('INVALID_STATE', 'The collecting entity changed since this payment was recorded', [
        { reason: 'entity_changed' },
      ]),
    );
  // ADR-0015: the account is held FOR UPDATE by the caller; the payment row before the invoices, which are locked here.
  const open = await tx.payments.openInvoicesOf(account.id);
  // I5 slice 3 (OQ-05): what cheques hold provisionally on these invoices is not open to this payment.
  const provisional = await tx.payments.provisionalOutstanding(open.map((o) => o.invoice.id));
  const invoices = open.map((o) => allocationInvoiceOf(o.invoice, o.lines, provisional.get(o.invoice.id) ?? 0n));
  const manual = override === undefined ? payment.manualAllocation : override === 'oldest_due' ? null : override;
  const split =
    within === undefined
      ? null
      : paidMeanwhileSplit(
          payment.amountMinor,
          invoices.filter((i) => within.includes(i.invoiceId)),
        );
  const chosen = split
    ? split.ok
      ? ok(split.value.allocation)
      : split
    : manual
      ? validateManualAllocation({ amountMinor: payment.amountMinor, invoices, requested: manual })
      : allocate(payment.amountMinor, invoices);
  // Architect M4: the recorded intent that went stale is a documented conflict; an explicit override is checked as input.
  if (!chosen.ok && manual && override === undefined && onStale === 'conflict')
    abort(
      domainError(
        ReceivablesErrorCodes.ALLOCATION_STALE,
        'The recorded manual allocation no longer fits the open invoices; confirm with an allocation or reject',
        [{ reason: 'allocation_stale' }],
      ),
    );
  const allocation: AllocationResult = must(chosen);
  if (override !== undefined)
    await tx.audit.record({
      action: 'receivables.payment.allocation.overridden',
      entityType: 'payment',
      entityId: payment.id,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      ...auditBy(ctx.actor, ctx.meta),
      before: { manualAllocation: payment.manualAllocation !== null },
      after: {
        mode: override === 'oldest_due' ? 'oldest_due' : 'manual',
        invoices: allocation.invoices.map((a) => ({ invoiceId: a.invoiceId, amountMinor: a.amountMinor.toString() })),
      },
    });
  // I5 slice 3 (BR-PAY-05, OQ-05): a cheque at received takes effect only with credit on receipt; otherwise its allocations
  // are written provisional (they count for BR-BIL-08 and against later payments) and nothing is paid, posted or lotted.
  const step = payment.mode === 'cheque' ? chequeStepEffects('received', payment.creditOnReceipt === true) : null;
  let effects: { readonly allocatedMinor: bigint; readonly advanceMinor: bigint; readonly invoiceIds: string[] };
  let allocations: PaymentAllocationRow[];
  let succeeded: ((receiptId: string) => ReturnType<typeof succeededPayload>) | null = null;
  if (step && step.allocations === 'record_provisional') {
    allocations = allocation.invoices.map((a) => ({
      id: ctx.ids.next(),
      paymentId: payment.id,
      accountId: account.id,
      invoiceId: a.invoiceId,
      amountMinor: a.amountMinor,
      lines: a.lines,
      provisional: true,
      reversesId: null,
      createdAt: now,
    }));
    if (allocations.length > 0) await tx.payments.insertAllocations(allocations);
    const allocatedMinor = allocations.reduce((sum, a) => sum + a.amountMinor, 0n);
    effects = {
      allocatedMinor,
      advanceMinor: payment.amountMinor - allocatedMinor,
      invoiceIds: allocations.map((a) => a.invoiceId),
    };
  } else {
    const money = await writeEffectiveMoney(tx, ctx, today, payment, account, allocation, open, 'payment_received');
    allocations = [...money.allocations];
    effects = {
      allocatedMinor: money.effects.allocatedMinor,
      advanceMinor: money.effects.advanceMinor,
      invoiceIds: money.effects.invoices.map((e) => e.invoiceId),
    };
    succeeded = (receiptId) => succeededPayload(payment, account, gate.entity.id, money.effects, receiptId, today);
  }
  // RCT-02 / BR-MNY-05: the receipt series row is the last lock; the number is taken here and nowhere else.
  const startYear = seriesStartYear(financialYearOf(today, gate.settings.financialYearStartMonth));
  const series = await receiptSeriesFor(tx, ctx, gate.entity, startYear);
  const receiptId = ctx.ids.next();
  const token = await tokens.issue(receiptId, ctx.tenantId);
  const number = await tx.numbering.allocate(series.id, now);
  const formatted = must(
    formatNumber({
      prefix: number.prefix,
      financialYearCode: financialYearCode(startYear, gate.settings.financialYearStartMonth),
      sequence: number.sequence,
    }),
  );
  const receipt: ReceiptRow = {
    id: receiptId,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    paymentId: payment.id,
    accountId: account.id,
    collectingEntityId: gate.entity.id,
    numberSeriesId: series.id,
    sequenceNo: number.sequence,
    number: formatted,
    financialYear: startYear,
    // BR-PAY-05 / OQ-06: a cheque's receipt is provisional ("Subject to Realisation") until it clears.
    state: step ? 'provisional' : 'issued',
    amountMinor: payment.amountMinor,
    issueDate: today,
    issuedAt: now,
    tokenHmac: token.hmac,
    tokenHmacKeyVersion: token.hmacKeyVersion,
    paymentDate: payment.paymentDate,
    createdAt: now,
    version: 1,
  };
  // The receipt row after the payment and the series (ADR-0015 addendum E); the sealed copy is written with it, once.
  await tx.receipts.insert(receipt, { sealed: token.sealed, keyVersion: token.sealKeyVersion });
  await tx.audit.record({
    action: 'receivables.payment.posted',
    entityType: 'payment',
    entityId: payment.id,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    ...auditBy(ctx.actor, ctx.meta),
    after: {
      accountId: account.id,
      amountMinor: payment.amountMinor.toString(),
      allocatedMinor: effects.allocatedMinor.toString(),
      advanceMinor: effects.advanceMinor.toString(),
      invoices: effects.invoiceIds,
    },
  });
  await tx.audit.record({
    action: 'receivables.receipt.issued',
    entityType: 'receipt',
    entityId: receipt.id,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    ...auditBy(ctx.actor, ctx.meta),
    after: { paymentId: payment.id, number: formatted, amountMinor: payment.amountMinor.toString() },
  });
  // Architect m6: payment.succeeded.v1 leaves exactly when the money takes effect (a cheque: credit on receipt, or clearance).
  if (succeeded)
    await tx.outbox.append({
      type: PAYMENT_SUCCEEDED,
      tenantId: ctx.tenantId,
      propertyId: ctx.propertyId,
      aggregateId: payment.id,
      payload: succeeded(receipt.id),
    });
  const issued: ReceiptIssuedPayload = {
    receiptId: receipt.id,
    paymentId: payment.id,
    accountId: account.id,
    state: receipt.state === 'provisional' ? 'provisional' : 'issued',
    amountMinor: payment.amountMinor.toString(),
    issueDate: today,
    receiptVersion: receipt.version,
  };
  await tx.outbox.append({
    type: RECEIPT_ISSUED,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    aggregateId: receipt.id,
    payload: issued,
  });
  return { payment, allocations, receipt };
}

// ---------- Use cases ----------

const ctxOf = (
  d: ReceivablesDeps,
  e: Entered,
  propertyId: string,
  actor: Actor,
  meta: RequestMeta,
): PostingContext => ({
  tenantId: e.tenantId,
  propertyId,
  timezone: e.timezone,
  actor,
  meta,
  ids: d.ids,
  clock: d.clock,
});

/** CLAUDE.md section 8: a version is a positive whole number. */
const validVersion = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

const reused = () =>
  err(appError(AppErrorCodes.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request'));

export class PaymentService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly tokens: ReceiptTokenIssuer,
    private readonly facts: ConsumerFactsPort,
    /** I5 slice 3 (OQ-119): the signer of instrument photo uploads; bound by the composition root. */
    private readonly uploads?: InstrumentUploadSigner,
    /** I6 slice 5 fix F1 (NFR-13): alerts a refunded booking invoice a reversal left owing (ids only). */
    private readonly monitor?: GatewayMonitor,
  ) {}

  /** The payment with its allocations, approvals, receipt and (a cheque) history, read in the caller's transaction. */
  private async detail(tx: ReceivablesTx, row: PaymentRow): Promise<PaymentDto> {
    const [allocations, approvals, receipts, history, reversals] = await Promise.all([
      tx.payments.allocationsOf([row.id]),
      tx.payments.approvalsOf([row.id]),
      tx.receipts.ofPayments([row.id]),
      row.mode === 'cheque'
        ? tx.payments.statusHistoryOf([row.id])
        : Promise.resolve(new Map<string, ChequeStatusChangeRow[]>()),
      tx.payments.reversalRequestsOf([row.id]),
    ]);
    return paymentView(row, {
      allocations: allocations.get(row.id) ?? [],
      approvals: approvals.get(row.id) ?? [],
      receipt: receipts.get(row.id) ?? null,
      history: history.get(row.id) ?? [],
      reversalRequests: reversals.get(row.id) ?? [],
    });
  }

  /** PAY-05: one step of a cheque's history, in the caller's transaction. */
  private async history(
    tx: ReceivablesTx,
    payment: PaymentRow,
    fromState: PaymentRow['state'] | null,
    toState: PaymentRow['state'],
    statusDate: LocalDate,
  ): Promise<void> {
    await tx.payments.insertStatusChange({
      id: this.d.ids.next(),
      paymentId: payment.id,
      fromState,
      toState,
      statusDate,
      reason: null,
      bounceChargeOutcome: null,
      bounceChargeInvoiceId: null,
      createdBy: null,
      createdAt: this.d.clock.now(),
    });
  }

  /** Architect m7 (F11): the payment answer rebuilt from its rows and the ids a keyed write stored. */
  private async rebuild(tx: ReceivablesTx, stored: StoredPaymentAnswer): Promise<PaymentDto | null> {
    const row = await tx.payments.get(stored.paymentId);
    if (!row) return null;
    const view = await this.detail(tx, row);
    return {
      ...view,
      ...(stored.duplicateReference ? { duplicateReference: { paymentIds: stored.duplicateReference } } : {}),
      ...(stored.duplicateCheque ? { duplicateCheque: { paymentIds: stored.duplicateCheque } } : {}),
    };
  }

  /** Architect m7 (F11): a replay of a keyed payment write, its body rebuilt; 422 when the key was used for another request. */
  private async replayPayment(
    e: Entered,
    propertyId: string,
    actor: Actor,
    idem: IdempotencyKeyInput,
  ): Promise<{ hit: false } | { hit: true; result: Awaited<R<IdempotentResponse<PaymentDto>>> }> {
    const stored = await this.d.uow.storedIdempotency({ tenantId: e.tenantId, propertyId }, actor.userId, idem.key);
    if (!stored || stored.statusCode === null) return { hit: false };
    if (stored.requestHash !== idem.requestHash) return { hit: true, result: reused() };
    const status = stored.statusCode;
    const body = await this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: actor.userId }, (tx) =>
      this.rebuild(tx, stored.response as StoredPaymentAnswer),
    );
    if (!body) throw new Error('the stored payment of a replay was not found');
    return { hit: true, result: ok({ status, body, replayed: true }) };
  }

  /** A replay of a keyed write: the stored first answer, or 422 when the key was used for another request. */
  private async replay<T>(
    e: Entered,
    propertyId: string,
    actor: Actor,
    idem: IdempotencyKeyInput,
  ): Promise<{ hit: false } | { hit: true; result: Awaited<R<IdempotentResponse<T>>> }> {
    const stored = await this.d.uow.storedIdempotency({ tenantId: e.tenantId, propertyId }, actor.userId, idem.key);
    if (!stored || stored.statusCode === null) return { hit: false };
    if (stored.requestHash !== idem.requestHash) return { hit: true, result: reused() };
    return { hit: true, result: ok({ status: stored.statusCode, body: stored.response as T, replayed: true }) };
  }

  /**
   * PAY-04 / BR-PAY-06 / BR-PAY-07 / OQ-102 / OQ-105: records an offline payment of one billable account. The approval plan
   * decides `success` (posted at once, with its receipt) or `pending_confirmation` (approval rows only).
   */
  async recordOffline(
    actor: Actor,
    propertyId: string,
    input: RecordOfflinePaymentInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<PaymentDto>> {
    const e = await enter(this.d, actor, propertyId, 'payment:create', meta, { type: 'payment' }, 'cash_within_limit');
    if (!e.ok) return e;
    const roles = rolesOnProperty(actor, e.value.tenantId, propertyId);
    // OQ-105: front desk records cash only, refused before any transaction (the plan repeats it under the gate).
    if (plannedRecorderRole(roles) === 'FRONT_DESK' && input.mode !== 'cash')
      return err(domainError('FORBIDDEN', 'Front desk may record cash payments only', [{ mode: input.mode }]));
    const bad = precheck(input, localDateInZone(this.d.clock.now(), e.value.timezone), {
      tenantId: e.value.tenantId,
      propertyId,
    });
    if (bad) return err(bad);
    const replayed = await this.replayPayment(e.value, propertyId, actor, idem);
    if (replayed.hit) return replayed.result;
    // Architect m6 (API-07): an instrument key names an object that is in the store, of an accepted type and size.
    const stored = input.instrumentUploadKey ? await this.inspectInstrument(input.instrumentUploadKey) : null;
    if (stored) return err(stored);
    const ctx = ctxOf(this.d, e.value, propertyId, actor, meta);
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    return auditDenialAfter(this.d, actor, 'payment:create', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          let fresh: PaymentDto | null = null;
          const written = await idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId: e.value.tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => {
              // 1. The posting gate FOR SHARE and the issuing entity (ADR-0015, OQ-67).
              const gate = await enterPostingGate(tx, ctx);
              const settings = (await tx.paymentSettings.get())?.settings ?? DEFAULT_PAYMENT_SETTINGS;
              const plan = must(
                planOfflinePayment({
                  mode: input.mode,
                  recorderRole: roles,
                  amountMinor: input.amountMinor,
                  paymentDate: input.paymentDate,
                  today: gate.today,
                  frontDeskCashLimitMinor: settings.frontDeskCashLimitMinor,
                  backdateLimitDays: settings.backdateLimitDays,
                }),
              );
              // 2. The payer's account FOR UPDATE (OQ-102: one account per payment).
              const account = await tx.accounts.get(input.accountId, { forUpdate: true });
              if (!account) return deny({ type: 'billable_account', id: input.accountId });
              // OQ-119: the instrument key must be one the upload route issued in this property, not used by a payment yet.
              const uploadKey = input.instrumentUploadKey ?? null;
              if (uploadKey !== null) {
                const upload = await tx.payments.instrumentUpload(uploadKey);
                if (!upload || upload.used)
                  abort(
                    invalid(
                      'instrumentUploadKey',
                      'must be a key issued by the instrument upload route for this property and not used by another payment',
                    ),
                  );
              }
              const now = this.d.clock.now();
              const posts = plan.initialState !== 'pending_confirmation';
              const row: PaymentRow = {
                id: this.d.ids.next(),
                tenantId: e.value.tenantId,
                propertyId,
                accountId: account.id,
                collectingEntityId: gate.entity.id,
                channel: 'offline',
                mode: input.mode,
                state: plan.initialState as PaymentRow['state'],
                amountMinor: input.amountMinor,
                paymentDate: input.paymentDate,
                reference: input.reference,
                bankName: input.bankName,
                instrumentUploadKey: uploadKey,
                recordedBy: actor.userId,
                cashLimitMinor: settings.frontDeskCashLimitMinor,
                backdateLimitDays: settings.backdateLimitDays,
                manualAllocation: input.allocations && input.allocations.length > 0 ? input.allocations : null,
                chequeNumber: input.mode === 'cheque' ? (input.chequeNumber ?? null) : null,
                chequeDate: input.mode === 'cheque' ? (input.chequeDate ?? null) : null,
                // BR-PAY-05 / OQ-05: the setting in force when the cheque is received decides when its money takes effect.
                creditOnReceipt: input.mode === 'cheque' && posts ? settings.creditOnReceipt : null,
                postedAt: posts ? now : null,
                createdAt: now,
                version: 1,
              };
              // OQ-125 (F11): a repeated non-cash reference is a warning, compared inside this transaction.
              const referenceKey = referenceKeyOf(row.mode, row.reference);
              const duplicates = referenceKey ? await tx.payments.duplicateReferences(row.mode, referenceKey) : [];
              // OQ-130: a cheque also warns on the same bank and cheque number (bounced included, rejected excluded).
              const chequeKey =
                row.mode === 'cheque' ? chequeDuplicateKeyOf(row.bankName, row.chequeNumber ?? null) : null;
              const sameCheque = chequeKey ? await tx.payments.duplicateCheques(chequeKey.bank, chequeKey.number) : [];
              await tx.payments.insert(row);
              await tx.audit.record({
                action: 'receivables.payment.recorded',
                entityType: 'payment',
                entityId: row.id,
                tenantId: e.value.tenantId,
                propertyId,
                ...auditBy(actor, meta),
                after: {
                  accountId: account.id,
                  mode: row.mode,
                  state: row.state,
                  amountMinor: row.amountMinor.toString(),
                  paymentDate: row.paymentDate,
                  approvals: [...plan.approvals],
                  manualAllocation: row.manualAllocation !== null,
                  duplicateReference: duplicates.length,
                  ...(row.mode === 'cheque' ? { duplicateCheque: sameCheque.length } : {}),
                },
              });
              if (plan.initialState === 'pending_confirmation') {
                // Architect M4: the recorded allocation is checked now, under the account and invoice locks.
                if (row.manualAllocation)
                  await validatePendingAllocation(tx, account, row.amountMinor, row.manualAllocation);
                // BR-PAY-07 / ADR-0011: no allocation, number, ledger row or receipt while it waits.
                // I7 slice 5 (OQ-332, additive): the staff who may confirm it are told, from this transaction's outbox.
                await tx.outbox.append({
                  type: PAYMENT_CONFIRMATION_REQUESTED,
                  tenantId: e.value.tenantId,
                  propertyId,
                  aggregateId: row.id,
                  payload: {
                    paymentId: row.id,
                    accountId: account.id,
                    mode: row.mode,
                    amountMinor: row.amountMinor.toString(),
                    paymentDate: row.paymentDate,
                    approvals: plan.approvals.filter((k): k is 'cash_limit' | 'backdate' => k !== 'reversal'),
                  } satisfies PaymentConfirmationRequestedPayload,
                });
                await tx.payments.insertApprovals(
                  plan.approvals.map((kind) => ({
                    id: this.d.ids.next(),
                    paymentId: row.id,
                    kind,
                    decision: null,
                    reason: null,
                    decidedBy: null,
                    decidedAt: null,
                  })),
                );
              } else {
                await postPayment(tx, ctx, gate, this.tokens, row, account, 'validation');
              }
              // PAY-05: a cheque's history starts with its first state, dated by the payment date.
              if (row.mode === 'cheque') await this.history(tx, row, null, row.state, row.paymentDate);
              const answer: StoredPaymentAnswer = {
                paymentId: row.id,
                ...(duplicates.length > 0 ? { duplicateReference: duplicates } : {}),
                ...(sameCheque.length > 0 ? { duplicateCheque: sameCheque } : {}),
              };
              fresh = await this.rebuild(tx, answer);
              // Architect m7 (F11): the stored answer holds ids only; the body is rebuilt on a replay.
              return { status: 201, body: answer };
            },
          );
          const body = written.replayed
            ? await this.rebuild(tx, written.body as StoredPaymentAnswer)
            : (fresh as PaymentDto | null);
          if (!body) throw new Error('the payment response was not built');
          return ok({ status: written.status, body, replayed: written.replayed });
        }),
      ),
    );
  }

  /**
   * BR-PAY-06 / BR-PAY-07 / OQ-07: confirms the waiting approvals the decider may give (every role they hold on the property;
   * never the recorder). When the last one is given the payment moves to `success` and posts in this transaction.
   */
  async confirm(
    actor: Actor,
    propertyId: string,
    paymentId: string,
    input: ConfirmInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<PaymentDto>> {
    const e = await enter(this.d, actor, propertyId, 'payment:update', meta, { type: 'payment', id: paymentId });
    if (!e.ok) return e;
    const badOverride = precheckOverride(input.allocation);
    if (badOverride) return err(badOverride);
    const replayed = await this.replay<PaymentDto>(e.value, propertyId, actor, idem);
    if (replayed.hit) return replayed.result;
    const roles = rolesOnProperty(actor, e.value.tenantId, propertyId);
    const ctx = ctxOf(this.d, e.value, propertyId, actor, meta);
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    return auditDenialAfter(this.d, actor, 'payment:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          let fresh: PaymentDto | null = null;
          const written = await idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId: e.value.tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => {
              // F10: the payment is looked up first (no lock), so an unknown one is an audited 404 even on a property
              // without a collecting entity; then the gate, the account and the payment row in the ADR-0015 order.
              const found = await tx.payments.get(paymentId);
              if (!found) return deny({ type: 'payment', id: paymentId });
              const gate = await enterPostingGate(tx, ctx);
              // ADR-0015: the account before the payment row, as every posting.
              const account = await tx.accounts.get(found.accountId, { forUpdate: true });
              if (!account) abort(domainError('INVALID_STATE', 'The account of the payment is missing'));
              const payment = await tx.payments.get(paymentId, { forUpdate: true });
              if (!payment) return deny({ type: 'payment', id: paymentId });
              if (payment.version !== input.version) abort(versionConflict());
              // Architect m9 / ADR-0011: the machine is chosen by channel and mode (a cheque goes to received, slice 3).
              const target = must(paymentDecisionTransition(payment, 'confirm'));
              const approvals = (await tx.payments.approvalsOf([paymentId])).get(paymentId) ?? [];
              const waiting = approvals.filter((a) => a.decision === null);
              const may = must(
                decidableApprovals({
                  pending: waiting.map((a) => a.kind),
                  deciderRoles: roles,
                  deciderId: actor.userId,
                  recordedBy: payment.recordedBy ?? '',
                  kind: input.kind,
                }),
              );
              const now = this.d.clock.now();
              for (const a of waiting.filter((w) => may.includes(w.kind))) {
                if (!(await tx.payments.decideApproval(a.id, { decision: 'approved', reason: null, decidedAt: now })))
                  abort(versionConflict());
                await tx.audit.record({
                  action: 'receivables.payment.approval.approved',
                  entityType: 'payment',
                  entityId: paymentId,
                  tenantId: e.value.tenantId,
                  propertyId,
                  ...auditBy(actor, meta),
                  after: { kind: a.kind, decision: 'approved' },
                });
              }
              const granted = [...approvals.filter((a) => a.decision === 'approved').map((a) => a.kind), ...may];
              const required = approvals.map((a) => a.kind);
              const release = approvalsSatisfied(required, granted);
              if (input.allocation !== undefined && !release)
                abort(
                  invalid('allocation', 'an allocation is given only with the confirmation that posts the payment'),
                );
              // BR-PAY-05 / OQ-05: a released cheque takes the credit-on-receipt setting in force now, fixed from then on.
              const creditOnReceipt =
                payment.mode === 'cheque' && release
                  ? ((await tx.paymentSettings.get())?.settings ?? DEFAULT_PAYMENT_SETTINGS).creditOnReceipt
                  : (payment.creditOnReceipt ?? null);
              const next: PaymentRow = release
                ? { ...payment, state: target, postedAt: now, creditOnReceipt, version: payment.version + 1 }
                : { ...payment, version: payment.version + 1 };
              if (!(await tx.payments.update(next, payment.version))) abort(versionConflict());
              if (release) {
                await tx.audit.record({
                  action: 'receivables.payment.confirmed',
                  entityType: 'payment',
                  entityId: paymentId,
                  tenantId: e.value.tenantId,
                  propertyId,
                  ...auditBy(actor, meta),
                  before: { state: payment.state },
                  after: { state: target },
                });
                await postPayment(tx, ctx, gate, this.tokens, next, account, 'conflict', input.allocation);
                if (next.mode === 'cheque') await this.history(tx, next, payment.state, target, next.paymentDate);
              }
              fresh = await this.detail(tx, next);
              return { status: 200, body: fresh };
            },
          );
          const body = written.replayed ? (written.body as PaymentDto) : (fresh as PaymentDto | null);
          if (!body) throw new Error('the payment response was not built');
          return ok({ status: written.status, body, replayed: written.replayed });
        }),
      ),
    );
  }

  /** OQ-07: rejects a waiting payment with a reason (terminal; no number consumed, nothing posted). Versioned, audited. */
  async reject(
    actor: Actor,
    propertyId: string,
    paymentId: string,
    input: RejectInput,
    meta: RequestMeta,
  ): R<PaymentDto> {
    const e = await enter(this.d, actor, propertyId, 'payment:update', meta, { type: 'payment', id: paymentId });
    if (!e.ok) return e;
    const reason = requireReason(input.reason);
    if (!reason.ok) return reason;
    const roles = rolesOnProperty(actor, e.value.tenantId, propertyId);
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    return auditDenialAfter(this.d, actor, 'payment:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          const payment = await tx.payments.get(paymentId, { forUpdate: true });
          if (!payment) return deny({ type: 'payment', id: paymentId });
          if (payment.version !== input.version) abort(versionConflict());
          // Architect m9 / OQ-112: the machine is chosen by channel and mode (a pending cheque is rejected too).
          must(paymentDecisionTransition(payment, 'reject'));
          const approvals = (await tx.payments.approvalsOf([paymentId])).get(paymentId) ?? [];
          const waiting = approvals.filter((a) => a.decision === null);
          const may = must(
            decidableApprovals({
              pending: waiting.map((a) => a.kind),
              deciderRoles: roles,
              deciderId: actor.userId,
              recordedBy: payment.recordedBy ?? '',
              kind: input.kind,
              // OQ-122: a tenant admin may reject a cash-limit approval (never confirm it).
              decision: 'reject',
            }),
          );
          const now = this.d.clock.now();
          for (const a of waiting.filter((w) => may.includes(w.kind)))
            if (
              !(await tx.payments.decideApproval(a.id, { decision: 'rejected', reason: reason.value, decidedAt: now }))
            )
              abort(versionConflict());
          const next: PaymentRow = { ...payment, state: 'rejected', version: payment.version + 1 };
          if (!(await tx.payments.update(next, payment.version))) abort(versionConflict());
          if (next.mode === 'cheque')
            await this.history(tx, next, payment.state, 'rejected', localDateInZone(now, e.value.timezone));
          await tx.audit.record({
            action: 'receivables.payment.rejected',
            entityType: 'payment',
            entityId: paymentId,
            tenantId: e.value.tenantId,
            propertyId,
            ...auditBy(actor, meta),
            before: { state: payment.state },
            // m11 / ADR-0014: the reason is free text; the audit row keeps its length, never its words.
            after: { state: 'rejected', kinds: may, reasonLength: reason.value.length },
          });
          return ok(await this.detail(tx, next));
        }),
      ),
    );
  }

  /**
   * PAY-05 / BR-PAY-05 / RCT-06 / E2E-04: a cheque deposited, cleared or bounced, at the version as last read, along the cheque
   * machine only. Cleared issues the receipt (and, with credit on receipt off, the money takes effect now); bounced reverses
   * exactly what the cheque did, cancels its receipt keeping the number and raises the configured bounce charge (OQ-103).
   * Idempotent (ADR-0007); by an accountant, a property manager or a tenant administrator (payment:update).
   */
  async chequeStatus(
    actor: Actor,
    propertyId: string,
    paymentId: string,
    input: ChequeStatusInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<PaymentDto>> {
    const e = await enter(this.d, actor, propertyId, 'payment:update', meta, { type: 'payment', id: paymentId });
    if (!e.ok) return e;
    const status = input.status;
    if (status !== 'deposited' && status !== 'cleared' && status !== 'bounced')
      return err(invalid('status', 'must be deposited, cleared or bounced'));
    if (!isLocalDate(input.date)) return err(invalid('date', 'must be a real calendar day YYYY-MM-DD'));
    const date = input.date;
    let reason: string | null = null;
    if (status === 'bounced') {
      const given = requireReason(input.reason);
      if (!given.ok) return given;
      reason = given.value;
    } else if (input.reason !== undefined && input.reason !== null) {
      return err(invalid('reason', 'only a bounce takes a reason'));
    }
    // OQ-131: an optional, audited waiver of the configured bounce charge, on a bounce only.
    const waive = input.waiveCharge;
    if (waive !== undefined && waive !== null && typeof waive !== 'boolean')
      return err(invalid('waiveCharge', 'must be true or false'));
    if (status !== 'bounced' && waive !== undefined && waive !== null)
      return err(invalid('waiveCharge', 'only a bounce takes waiveCharge'));
    const waiveCharge = waive === true;
    const replayed = await this.replayPayment(e.value, propertyId, actor, idem);
    if (replayed.hit) return replayed.result;
    const ctx = ctxOf(this.d, e.value, propertyId, actor, meta);
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    return auditDenialAfter(this.d, actor, 'payment:update', e.value, propertyId, meta, async (deny) => {
      // OQ-103 / OQ-64 / OQ-133 (architect m3): the settings are read first; the bounce charge's party and bill-to person are
      // read from the other contexts only when a charge is configured and not waived, before the posting transaction opens.
      let billing = null as Awaited<ReturnType<typeof chequeBillingParty>> | null;
      if (status === 'bounced') {
        const pre = await this.d.uow.run(scope, async (tx) => {
          const found = await tx.payments.get(paymentId);
          const settings = (await tx.paymentSettings.get())?.settings ?? DEFAULT_PAYMENT_SETTINGS;
          return { account: found ? await tx.accounts.get(found.accountId) : null, settings };
        });
        if (pre.account && readsBounceParty(pre.settings, waiveCharge))
          billing = await chequeBillingParty(this.d, e.value.tenantId, propertyId, pre.account, this.d.clock.now());
      }
      return abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          let fresh: PaymentDto | null = null;
          const written = await idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId: e.value.tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => {
              // ADR-0015 addendum E: an unlocked lookup first (an unknown payment is an audited 404), then the gate, the
              // account and the payment row.
              const found = await tx.payments.get(paymentId);
              if (!found) return deny({ type: 'payment', id: paymentId });
              const gate = await enterPostingGate(tx, ctx);
              const account = await tx.accounts.get(found.accountId, { forUpdate: true });
              if (!account) abort(domainError('INVALID_STATE', 'The account of the payment is missing'));
              const payment = await tx.payments.get(paymentId, { forUpdate: true });
              if (!payment) return deny({ type: 'payment', id: paymentId });
              if (payment.version !== input.version) abort(versionConflict());
              const moved = await changeChequeStatus(tx, ctx, gate, payment, account, {
                status,
                date,
                reason,
                billing: billing && billing.party.id === (account.unitId ?? account.memberId) ? billing : null,
                waiveCharge,
              });
              fresh = await this.detail(tx, moved);
              // Architect m7 (F11): ids only in the stored answer; the bounce reason is never kept there.
              return { status: 200, body: { paymentId: moved.id } satisfies StoredPaymentAnswer };
            },
          );
          const body = written.replayed
            ? await this.rebuild(tx, written.body as StoredPaymentAnswer)
            : (fresh as PaymentDto | null);
          if (!body) throw new Error('the payment response was not built');
          return ok({ status: written.status, body, replayed: written.replayed });
        }),
      );
    });
  }

  /**
   * I5 slice 5 (PAY-07, OQ-07): the permission a reversal step is entered with, from the BRD matrix row "Payment reversal": an
   * accountant `request`s and a tenant administrator `create`s a request; a property manager `approve`s and a tenant
   * administrator `update`s (decides) one. Whichever the actor holds on the property; the first when neither (refused there).
   */
  private reversalPermission(actor: Actor, propertyId: string, step: 'request' | 'decide'): Permission {
    const [first, second]: [Permission, Permission] =
      step === 'request'
        ? ['payment.reversal:request', 'payment.reversal:create']
        : ['payment.reversal:approve', 'payment.reversal:update'];
    const scope = { tenantId: actor.activeTenantId ?? '', propertyId };
    return !authorize(actor, first, scope).ok && authorize(actor, second, scope).ok ? second : first;
  }

  /**
   * PAY-07 / OQ-07: an accountant or a tenant administrator asks for a payment to be reversed, with a reason. Only an online or
   * offline `success` or a `cleared` cheque (ADR-0011); one waiting request at a time (`reversal_pending`). Nothing financial
   * moves until a property manager or a tenant administrator approves it. Idempotent (ADR-0007); audited (the reason's length
   * only). The payment row is locked so two requests serialise.
   */
  async requestReversal(
    actor: Actor,
    propertyId: string,
    paymentId: string,
    input: RequestReversalInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<PaymentDto>> {
    const permission = this.reversalPermission(actor, propertyId, 'request');
    const e = await enter(this.d, actor, propertyId, permission, meta, { type: 'payment', id: paymentId });
    if (!e.ok) return e;
    const reason = requireReason(input.reason);
    if (!reason.ok) return reason;
    const replayed = await this.replayPayment(e.value, propertyId, actor, idem);
    if (replayed.hit) return replayed.result;
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    return auditDenialAfter(this.d, actor, permission, e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          let fresh: PaymentDto | null = null;
          const written = await idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId: e.value.tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => {
              const payment = await tx.payments.get(paymentId, { forUpdate: true });
              if (!payment) return deny({ type: 'payment', id: paymentId });
              const requests = (await tx.payments.reversalRequestsOf([paymentId])).get(paymentId) ?? [];
              must(reversalRequestable({ payment, pendingRequest: requests.some((r) => r.decision === null) }));
              const id = this.d.ids.next();
              await tx.payments.insertReversalRequest({ id, paymentId, reason: reason.value });
              // I7 slice 5 (OQ-332, PAY-07, additive): the staff who may decide it are told (never the reason).
              await tx.outbox.append({
                type: PAYMENT_REVERSAL_REQUESTED,
                tenantId: e.value.tenantId,
                propertyId,
                aggregateId: paymentId,
                payload: {
                  paymentId,
                  requestId: id,
                  accountId: payment.accountId,
                  amountMinor: payment.amountMinor.toString(),
                } satisfies PaymentReversalRequestedPayload,
              });
              await tx.audit.record({
                action: 'receivables.payment.reversal.requested',
                entityType: 'payment',
                entityId: paymentId,
                tenantId: e.value.tenantId,
                propertyId,
                ...auditBy(actor, meta),
                // ADR-0014: the reason is free text; the audit row keeps its length, never its words.
                after: { requestId: id, state: payment.state, reasonLength: reason.value.length },
              });
              fresh = await this.detail(tx, payment);
              return { status: 201, body: { paymentId } satisfies StoredPaymentAnswer };
            },
          );
          const body = written.replayed
            ? await this.rebuild(tx, written.body as StoredPaymentAnswer)
            : (fresh as PaymentDto | null);
          if (!body) throw new Error('the payment response was not built');
          return ok({ status: written.status, body, replayed: written.replayed });
        }),
      ),
    );
  }

  /**
   * PAY-07 / OQ-07 / RCT-06 / BR-PAY-08: a property manager or a tenant administrator (never the requester) approves a waiting
   * reversal request at its version; one posting transaction reverses exactly what the payment did and cancels its receipt
   * keeping its number. The lock order is ADR-0015's: the idempotency claim, the posting gate FOR SHARE (the full check, OQ-155:
   * a pending entity change is ENTITY_CHANGE_PENDING, another entity in force INVALID_STATE entity_changed), the account FOR
   * UPDATE, the payment row FOR UPDATE, the invoices ascending id, the receipt last.
   * An online reversal moves only our books; no gateway refund is made (PAY-13 is R1). Idempotent (ADR-0007).
   */
  async approveReversal(
    actor: Actor,
    propertyId: string,
    paymentId: string,
    requestId: string,
    input: DecideReversalInput,
    idem: IdempotencyKeyInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<PaymentDto>> {
    const permission = this.reversalPermission(actor, propertyId, 'decide');
    const e = await enter(this.d, actor, propertyId, permission, meta, { type: 'payment', id: paymentId });
    if (!e.ok) return e;
    if (!validVersion(input.version)) return err(invalid('version', 'must be a positive whole number'));
    const replayed = await this.replayPayment(e.value, propertyId, actor, idem);
    if (replayed.hit) return replayed.result;
    const roles = rolesOnProperty(actor, e.value.tenantId, propertyId);
    const ctx = ctxOf(this.d, e.value, propertyId, actor, meta);
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    const debts: RefundDebt[] = [];
    const answer = await auditDenialAfter(this.d, actor, permission, e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          debts.length = 0;
          let fresh: PaymentDto | null = null;
          const written = await idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId: e.value.tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => {
              // ADR-0015 addendum E: an unlocked lookup first (an unknown payment is an audited 404), then the full posting gate
              // (OQ-155: ENTITY_CHANGE_PENDING, and entity_changed when another entity is in force), the account and the payment.
              const found = await tx.payments.get(paymentId);
              if (!found) return deny({ type: 'payment', id: paymentId });
              const gate = await enterReversalGate(tx, ctx, found);
              const account = await tx.accounts.get(found.accountId, { forUpdate: true });
              if (!account) abort(domainError('INVALID_STATE', 'The account of the payment is missing'));
              const payment = await tx.payments.get(paymentId, { forUpdate: true });
              if (!payment) return deny({ type: 'payment', id: paymentId });
              const request = await this.reversalRequestOf(tx, paymentId, requestId);
              if (!request) return deny({ type: 'payment_reversal_request', id: requestId });
              must(
                reversalDecision({
                  deciderRoles: roles,
                  deciderId: actor.userId,
                  requestedBy: request.requestedBy,
                  decision: 'approve',
                  decided: request.decision,
                }),
              );
              if (request.version !== input.version) abort(versionConflict());
              must(reversalTransition(payment));
              const now = this.d.clock.now();
              if (
                !(await tx.payments.decideReversalRequest(
                  request.id,
                  { decision: 'approved', reason: null, decidedAt: now },
                  request.version,
                ))
              )
                abort(versionConflict());
              await tx.audit.record({
                action: 'receivables.payment.reversal.approved',
                entityType: 'payment',
                entityId: paymentId,
                tenantId: e.value.tenantId,
                propertyId,
                ...auditBy(actor, meta),
                after: { requestId: request.id, decision: 'approved' },
              });
              const moved = await postReversal(tx, ctx, gate, payment, account, request, (d) => debts.push(d));
              fresh = await this.detail(tx, moved);
              return { status: 200, body: { paymentId } satisfies StoredPaymentAnswer };
            },
          );
          const body = written.replayed
            ? await this.rebuild(tx, written.body as StoredPaymentAnswer)
            : (fresh as PaymentDto | null);
          if (!body) throw new Error('the payment response was not built');
          return ok({ status: written.status, body, replayed: written.replayed });
        }),
      ),
    );
    // F1 (NFR-13): after the commit, each refunded booking invoice left owing is alerted (ids only).
    if (answer.ok)
      for (const d of debts)
        this.monitor?.alert(d.origin === 'deposit_release' ? DEPOSIT_RELEASE_DEBT_ALERT : REFUND_DEBT_ALERT, {
          tenantId: e.value.tenantId,
          propertyId,
          invoiceId: d.invoiceId,
          lotId: d.lotId,
        });
    return answer;
  }

  /**
   * PAY-07 / OQ-07: a property manager or a tenant administrator (never the requester) rejects a waiting reversal request at its
   * version, with a reason. Nothing financial moves; the payment may be requested again. Versioned, audited (the reason's
   * length only).
   */
  async rejectReversal(
    actor: Actor,
    propertyId: string,
    paymentId: string,
    requestId: string,
    input: DecideReversalInput,
    meta: RequestMeta,
  ): R<PaymentDto> {
    const permission = this.reversalPermission(actor, propertyId, 'decide');
    const e = await enter(this.d, actor, propertyId, permission, meta, { type: 'payment', id: paymentId });
    if (!e.ok) return e;
    if (!validVersion(input.version)) return err(invalid('version', 'must be a positive whole number'));
    const reason = requireReason(input.reason);
    if (!reason.ok) return reason;
    const roles = rolesOnProperty(actor, e.value.tenantId, propertyId);
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    return auditDenialAfter(this.d, actor, permission, e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx) => {
          const payment = await tx.payments.get(paymentId, { forUpdate: true });
          if (!payment) return deny({ type: 'payment', id: paymentId });
          const request = await this.reversalRequestOf(tx, paymentId, requestId);
          if (!request) return deny({ type: 'payment_reversal_request', id: requestId });
          must(
            reversalDecision({
              deciderRoles: roles,
              deciderId: actor.userId,
              requestedBy: request.requestedBy,
              decision: 'reject',
              decided: request.decision,
            }),
          );
          if (request.version !== input.version) abort(versionConflict());
          if (
            !(await tx.payments.decideReversalRequest(
              request.id,
              { decision: 'rejected', reason: reason.value, decidedAt: this.d.clock.now() },
              request.version,
            ))
          )
            abort(versionConflict());
          await tx.audit.record({
            action: 'receivables.payment.reversal.rejected',
            entityType: 'payment',
            entityId: paymentId,
            tenantId: e.value.tenantId,
            propertyId,
            ...auditBy(actor, meta),
            after: { requestId: request.id, decision: 'rejected', reasonLength: reason.value.length },
          });
          return ok(await this.detail(tx, payment));
        }),
      ),
    );
  }

  /** I5 slice 5 (PAY-07): one reversal request of this payment, or null (a request of another payment is not this one's). */
  private async reversalRequestOf(
    tx: ReceivablesTx,
    paymentId: string,
    requestId: string,
  ): Promise<ReversalRequestRow | null> {
    const requests = (await tx.payments.reversalRequestsOf([paymentId])).get(paymentId) ?? [];
    return requests.find((r) => r.id === requestId) ?? null;
  }

  /**
   * OQ-119 / PAY-04 / API-07: a short-lived signed upload for the photo of a payment instrument. The key is made here (tenant,
   * property, a new UUID) and recorded, so a payment accepts it only when this property issued it. For those who record
   * offline payments (front desk included).
   */
  async requestInstrumentUpload(
    actor: Actor,
    propertyId: string,
    contentType: string,
    meta: RequestMeta,
    idem?: IdempotencyKeyInput,
  ): R<InstrumentUploadDto> {
    const e = await enter(this.d, actor, propertyId, 'payment:create', meta, { type: 'payment' }, 'cash_within_limit');
    if (!e.ok) return e;
    if (!(INSTRUMENT_UPLOAD_TYPES as readonly string[]).includes(contentType))
      return err(invalid('contentType', `must be one of ${INSTRUMENT_UPLOAD_TYPES.join(', ')}`));
    const signer = this.uploads;
    if (!signer) throw new Error('the instrument upload signer is not bound');
    const scope = { tenantId: e.value.tenantId, propertyId, userId: actor.userId };
    // Contract-tester gap 4 (API-07): with an Idempotency-Key a repeat returns the same key, freshly signed; another request
    // under the key is 422. The stored answer holds the upload id only.
    const stored = idem ? await this.d.uow.storedIdempotency(scope, actor.userId, idem.key) : null;
    if (idem && stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash) return reused();
      const { uploadId } = stored.response as { uploadId: string };
      return ok(
        await this.signInstrument(signer, instrumentUploadKeyOf(e.value.tenantId, propertyId, uploadId), contentType),
      );
    }
    // Contract-tester gap 4: a per-user limit on the shared limiter, before anything is recorded or signed.
    const hit = await this.d.numberLookups.hit(
      `instrument-upload:${e.value.tenantId}:${actor.userId}`,
      INSTRUMENT_UPLOADS_PER_HOUR,
      3600,
    );
    if (!hit.allowed)
      return err(
        appError(AppErrorCodes.RATE_LIMITED, 'Too many instrument uploads; try again later', [
          { window: '1h', limit: INSTRUMENT_UPLOADS_PER_HOUR },
        ]),
      );
    const id = this.d.ids.next();
    const key = instrumentUploadKeyOf(e.value.tenantId, propertyId, id);
    const now = this.d.clock.now();
    const expiresAt = new Date(now.getTime() + INSTRUMENT_UPLOAD_TTL_SECONDS * 1000);
    let issued: string = id;
    await this.d.uow.run(scope, async (tx) => {
      if (idem) {
        const written = await idempotentWrite(
          tx.idempotency,
          { key: idem.key, tenantId: e.value.tenantId, actorId: actor.userId, requestHash: idem.requestHash, now },
          async () => {
            await this.issueInstrument(tx, e.value.tenantId, propertyId, actor, meta, {
              id,
              key,
              contentType,
              expiresAt,
            });
            return { status: 201, body: { uploadId: id } };
          },
        );
        issued = (written.body as { uploadId: string }).uploadId;
        return;
      }
      await this.issueInstrument(tx, e.value.tenantId, propertyId, actor, meta, { id, key, contentType, expiresAt });
    });
    return ok(
      await this.signInstrument(signer, instrumentUploadKeyOf(e.value.tenantId, propertyId, issued), contentType),
    );
  }

  /** Architect m6 (API-07): the stored instrument photo is checked (exists, type, size); a refusal, or null when it is fine. */
  private async inspectInstrument(key: string): Promise<DomainError | null> {
    const refuse = () =>
      invalid(
        'instrumentUploadKey',
        'must name an uploaded PNG, JPEG or PDF of at most 5 MiB issued for this property',
      );
    if (!this.uploads?.inspectObject) return refuse();
    const object = await this.uploads.inspectObject(key);
    if (!object) return refuse();
    if (!(INSTRUMENT_UPLOAD_TYPES as readonly string[]).includes(object.contentType)) return refuse();
    if (object.sizeBytes < 1 || object.sizeBytes > INSTRUMENT_UPLOAD_MAX_BYTES) return refuse();
    return null;
  }

  private async signInstrument(
    signer: InstrumentUploadSigner,
    key: string,
    contentType: string,
  ): Promise<InstrumentUploadDto> {
    const signed = await signer.presignUpload({
      key,
      contentType,
      maxBytes: INSTRUMENT_UPLOAD_MAX_BYTES,
      expiresInSeconds: INSTRUMENT_UPLOAD_TTL_SECONDS,
    });
    return {
      key,
      url: signed.url,
      fields: signed.fields,
      expiresAt: signed.expiresAt,
      maxBytes: INSTRUMENT_UPLOAD_MAX_BYTES,
    };
  }

  private async issueInstrument(
    tx: ReceivablesTx,
    tenantId: string,
    propertyId: string,
    actor: Actor,
    meta: RequestMeta,
    row: { readonly id: string; readonly key: string; readonly contentType: string; readonly expiresAt: Date },
  ): Promise<void> {
    await tx.payments.insertInstrumentUpload(row);
    await tx.audit.record({
      action: 'receivables.payment.instrument_upload.issued',
      entityType: 'payment_instrument_upload',
      entityId: row.id,
      tenantId,
      propertyId,
      ...auditBy(actor, meta),
      after: { contentType: row.contentType, expiresAt: row.expiresAt.toISOString() },
    });
  }

  /** API-08: the payments of the property, newest first, filtered by account, state and mode (the cheque register). */
  async list(
    actor: Actor,
    propertyId: string,
    request: PageRequest,
    filter: PaymentFilter,
    meta: RequestMeta,
  ): R<Page<PaymentDto>> {
    const e = await enter(this.d, actor, propertyId, 'payment:read', meta, { type: 'payment' });
    if (!e.ok) return e;
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const page = await tx.payments.page(request, filter);
      const ids = page.items.map((p) => p.id);
      const cheques = page.items.filter((p) => p.mode === 'cheque').map((p) => p.id);
      const [allocations, approvals, receipts, history, reversals] = await Promise.all([
        tx.payments.allocationsOf(ids),
        tx.payments.approvalsOf(ids),
        tx.receipts.ofPayments(ids),
        cheques.length > 0
          ? tx.payments.statusHistoryOf(cheques)
          : Promise.resolve(new Map<string, ChequeStatusChangeRow[]>()),
        // I5 slice 5 (PAY-07): batched like the rest (no N+1).
        tx.payments.reversalRequestsOf(ids),
      ]);
      const items = page.items.map((p) =>
        paymentView(p, {
          allocations: allocations.get(p.id) ?? [],
          approvals: approvals.get(p.id) ?? [],
          receipt: receipts.get(p.id) ?? null,
          history: history.get(p.id) ?? [],
          reversalRequests: reversals.get(p.id) ?? [],
        }),
      );
      return ok({ items, nextCursor: page.nextCursor });
    });
  }

  /** BR-ACC-01: one payment of the property with its allocations, approvals and receipt; another is an audited 404. */
  async get(actor: Actor, propertyId: string, paymentId: string, meta: RequestMeta): R<PaymentDto> {
    const e = await enter(this.d, actor, propertyId, 'payment:read', meta, { type: 'payment', id: paymentId });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'payment:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.payments.get(paymentId);
          if (!row) return deny({ type: 'payment', id: paymentId });
          // I5 slice 8 (PAY-03, BR-PAY-09): the staff detail names the gateway ids of an online payment, nothing more.
          const gateway: PaymentGatewayDto | null =
            row.channel === 'online'
              ? {
                  orderId: row.gatewayOrderId ?? null,
                  paymentId: row.gatewayPaymentId ?? null,
                  captureReview:
                    row.captureReview ??
                    captureMethodReview(row.convenienceFeeMethod ?? null, row.capturedMethod ?? null),
                  ...((row.convenienceFeeMinor ?? 0n) > 0n
                    ? {
                        convenienceFee: {
                          method: row.convenienceFeeMethod ?? null,
                          amountMinor: toMinor(row.convenienceFeeMinor ?? 0n),
                        },
                        orderAmountMinor: toMinor(row.amountMinor + (row.convenienceFeeMinor ?? 0n)),
                      }
                    : {}),
                }
              : null;
          return ok({ ...(await this.detail(tx, row)), gateway });
        }),
      ),
    );
  }

  /**
   * I5 slice 8 (PAY-04, PAY-06, BR-PAY-04, API-04): how `amountMinor` would be allocated over the account's open invoices, oldest
   * due first (the allocation the posting runs, provisional cheque holds counted), and what would become advance. Read only:
   * nothing is written and no row is locked, so the answer may be stale when the payment is recorded. Another property's or
   * tenant's account is an audited 404.
   */
  async previewAllocation(
    actor: Actor,
    propertyId: string,
    input: {
      readonly accountId: string;
      readonly amountMinor: bigint;
      /** I5 slice 8 fix (architect m5): with the date, the answer says whether the payment would wait for approval. */
      readonly mode?: RecordOfflinePaymentInput['mode'] | undefined;
      readonly paymentDate?: LocalDate | undefined;
    },
    meta: RequestMeta,
  ): R<AllocationPreviewDto> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'payment:create',
      meta,
      { type: 'billable_account', id: input.accountId },
      'cash_within_limit',
    );
    if (!e.ok) return e;
    if (input.amountMinor < 1n) return err(invalid('amountMinor', 'must be a positive whole number of paise'));
    const roles = rolesOnProperty(actor, e.value.tenantId, propertyId);
    // OQ-105: as the record, front desk previews cash only (refused before any transaction).
    if (input.mode !== undefined && plannedRecorderRole(roles) === 'FRONT_DESK' && input.mode !== 'cash')
      return err(domainError('FORBIDDEN', 'Front desk may record cash payments only', [{ mode: input.mode }]));
    if (input.paymentDate !== undefined) {
      if (!isLocalDate(input.paymentDate)) return err(invalid('paymentDate', 'must be a real calendar day YYYY-MM-DD'));
      if (daysBetween(input.paymentDate, localDateInZone(this.d.clock.now(), e.value.timezone)) < 0)
        return err(invalid('paymentDate', 'cannot be in the future'));
    }
    return auditDenialAfter(this.d, actor, 'payment:create', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const account = await tx.accounts.get(input.accountId);
          if (!account) return deny({ type: 'billable_account', id: input.accountId });
          const open = await tx.payments.openInvoicesOf(account.id, { lock: false });
          const provisional = await tx.payments.provisionalOutstanding(open.map((o) => o.invoice.id));
          const invoices = open.map((o) =>
            allocationInvoiceOf(o.invoice, o.lines, provisional.get(o.invoice.id) ?? 0n),
          );
          const result = must(allocate(input.amountMinor, invoices));
          const share = new Map(result.invoices.map((x) => [x.invoiceId, x.amountMinor] as const));
          const byId = new Map(open.map((o) => [o.invoice.id, o.invoice] as const));
          // The order the allocation reads them in (BR-PAY-04), the domain's own (architect m3: no second copy here).
          const ordered = inAllocationOrder(invoices);
          const allocated = result.invoices.reduce((sum, x) => sum + x.amountMinor, 0n);
          // Architect m5 (BR-PAY-06, BR-PAY-07): the record's own plan, on the settings in force and the property-local today.
          let approvalsRequired: AllocationPreviewDto['approvalsRequired'] = null;
          if (input.mode !== undefined && input.paymentDate !== undefined) {
            const settings = (await tx.paymentSettings.get())?.settings ?? DEFAULT_PAYMENT_SETTINGS;
            const plan = planOfflinePayment({
              mode: input.mode,
              recorderRole: roles,
              amountMinor: input.amountMinor,
              paymentDate: input.paymentDate,
              today: localDateInZone(this.d.clock.now(), e.value.timezone),
              frontDeskCashLimitMinor: settings.frontDeskCashLimitMinor,
              backdateLimitDays: settings.backdateLimitDays,
            });
            if (!plan.ok) return err(plan.error);
            approvalsRequired = plan.value.approvals.filter(
              (k): k is 'cash_limit' | 'backdate' => k === 'cash_limit' || k === 'backdate',
            );
          }
          return ok({
            accountId: account.id,
            amountMinor: toMinor(input.amountMinor),
            currency: 'INR' as const,
            invoices: ordered
              .filter((x) => x.totalMinor - x.settledMinor > 0n)
              .map((x) => ({
                invoiceId: x.invoiceId,
                number: byId.get(x.invoiceId)?.number ?? null,
                dueDate: x.dueDate,
                openMinor: toMinor(x.totalMinor - x.settledMinor),
                amountMinor: toMinor(share.get(x.invoiceId) ?? 0n),
              })),
            allocatedMinor: toMinor(allocated),
            advanceMinor: toMinor(result.advanceMinor),
            approvalsRequired,
          });
        }),
      ),
    );
  }

  /**
   * RCT-01: the receipts of the property, newest first. I5 slice 7 (ADR-0008 A1, OQ-116, RCT-02): `number` is an exact match on
   * the display number, a search within the staff list only (receipt read, unrestricted), limited per user on the same budget
   * as the invoice number filter (N1); a number of another tenant or property is simply not in this property's page.
   */
  async listReceipts(
    actor: Actor,
    propertyId: string,
    request: PageRequest,
    filter: ReceiptFilter,
    meta: RequestMeta,
  ): R<Page<ReceiptDto>> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'receipt' });
    if (!e.ok) return e;
    if (filter.number !== undefined) {
      const hit = await this.d.numberLookups.hit(
        numberBudgetKey(e.value.tenantId, actor.userId),
        NUMBER_LOOKUPS_PER_MINUTE,
        60,
      );
      if (!hit.allowed)
        return err(
          appError(AppErrorCodes.RATE_LIMITED, 'Too many number lookups; try again later', [
            { window: '1m', limit: NUMBER_LOOKUPS_PER_MINUTE },
          ]),
        );
    }
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const page = await tx.receipts.page(request, filter);
      return ok({ items: page.items.map(receiptView), nextCursor: page.nextCursor });
    });
  }

  /** BR-ACC-01: one receipt of the property; another is an audited 404. */
  async getReceipt(actor: Actor, propertyId: string, receiptId: string, meta: RequestMeta): R<ReceiptDto> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'receipt', id: receiptId });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'receipt:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.receipts.get(receiptId);
          if (!row) return deny({ type: 'receipt', id: receiptId });
          return ok(receiptView(row));
        }),
      ),
    );
  }

  /**
   * BR-ACC-02: the posted payments of the accounts the consumer may see (their member account, units they occupy now). The
   * consumer's grant is receipt:read with the own scope; which accounts are theirs is decided by residency's facts.
   */
  async myPayments(
    actor: Actor,
    propertyId: string,
    request: PageRequest,
    meta: RequestMeta,
  ): R<Page<ConsumerPaymentDto>> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'payment' }, 'own');
    if (!e.ok) return e;
    const facts = await this.facts.consumerFacts({
      tenantId: e.value.tenantId,
      propertyId,
      userId: actor.userId,
      asOf: this.d.clock.now(),
    });
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const page = await tx.payments.visibleTo(
        { unitIds: [...facts.activeUnitIds], memberId: facts.memberId },
        request,
      );
      const ids = page.items.map((p) => p.id);
      const [allocations, receipts] = await Promise.all([tx.payments.allocationsOf(ids), tx.receipts.ofPayments(ids)]);
      return ok({
        items: page.items.map((p) => consumerPaymentView(p, allocations.get(p.id) ?? [], receipts.get(p.id) ?? null)),
        nextCursor: page.nextCursor,
      });
    });
  }

  /**
   * I6 slice 0 (OQ-183, BR-ACC-02, API-08): one payment of the accounts the consumer may see, in the list's consumer shape, for
   * the checkout return page. Ownership is the list's (residency's facts: their member account, units they occupy now) and the
   * grant is the list's (receipt:read with the own scope); `consumerMaySeePayment` decides which states show. Anything else, an
   * unknown id included, is an audited 404 with one denial row (BR-ACC-01). A staff caller has no own accounts, so every payment
   * is a 404 here, as the list shows them nothing.
   */
  async myPayment(actor: Actor, propertyId: string, paymentId: string, meta: RequestMeta): R<ConsumerPaymentDto> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'payment', id: paymentId }, 'own');
    if (!e.ok) return e;
    const facts = await this.facts.consumerFacts({
      tenantId: e.value.tenantId,
      propertyId,
      userId: actor.userId,
      asOf: this.d.clock.now(),
    });
    return auditDenialAfter(this.d, actor, 'receipt:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.payments.get(paymentId);
          if (!row || !consumerMaySeePayment(row)) return deny({ type: 'payment', id: paymentId });
          const account = await tx.accounts.get(row.accountId);
          if (!account || !canViewAccount(account, facts)) return deny({ type: 'payment', id: paymentId });
          const [allocations, receipts] = await Promise.all([
            tx.payments.allocationsOf([row.id]),
            tx.receipts.ofPayments([row.id]),
          ]);
          return ok(consumerPaymentView(row, allocations.get(row.id) ?? [], receipts.get(row.id) ?? null));
        }),
      ),
    );
  }

  /** BR-ACC-02: the receipts of the accounts the consumer may see, newest first. */
  async myReceipts(actor: Actor, propertyId: string, request: PageRequest, meta: RequestMeta): R<Page<ReceiptDto>> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'receipt' }, 'own');
    if (!e.ok) return e;
    const facts = await this.facts.consumerFacts({
      tenantId: e.value.tenantId,
      propertyId,
      userId: actor.userId,
      asOf: this.d.clock.now(),
    });
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const page = await tx.receipts.visibleTo(
        { unitIds: [...facts.activeUnitIds], memberId: facts.memberId },
        request,
      );
      return ok({ items: page.items.map(receiptView), nextCursor: page.nextCursor });
    });
  }
}
