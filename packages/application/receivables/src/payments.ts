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
  allocate,
  approvalsSatisfied,
  decidableApprovals,
  decisionTransition,
  DEFAULT_PAYMENT_SETTINGS,
  financialYearCode,
  firstFreeReceiptPrefix,
  formatNumber,
  nextLedgerEntry,
  paymentEffects,
  planOfflinePayment,
  plannedRecorderRole,
  RECEIPT_SERIES,
  ReceivablesErrorCodes,
  requireReason,
  seriesStartYear,
  validateManualAllocation,
  type AllocationInvoice,
  type AllocationResult,
  type ApprovalKind,
} from '@propsquare/domain-receivables';
import {
  coveringGrants,
  daysBetween,
  domainError,
  err,
  financialYearOf,
  localDateInZone,
  ok,
  type Actor,
  type DomainError,
  type LocalDate,
  type TenantRole,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict, type Entered } from './access';
import type { ConsumerFactsPort } from './consumer-documents';
import { toMinor } from './dto';
import { PAYMENT_SUCCEEDED, RECEIPT_ISSUED, type PaymentSucceededPayload, type ReceiptIssuedPayload } from './events';
import { enterPostingGate, type PostingContext, type PostingGate } from './posting';
import type {
  AccountRow,
  CollectingEntityRow,
  InvoiceLineRow,
  InvoiceRow,
  ManualAllocation,
  NumberSeriesRow,
  OfflineNonChequeMode,
  PaymentAllocationRow,
  PaymentApprovalRow,
  PaymentFilter,
  PaymentRow,
  R,
  ReceiptFilter,
  ReceiptRow,
  ReceivablesDeps,
  ReceivablesTx,
} from './ports';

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
  issue(receiptId: string): Promise<{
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
  readonly mode: OfflineNonChequeMode;
  readonly amountMinor: bigint;
  readonly paymentDate: LocalDate;
  readonly reference: string | null;
  readonly bankName: string | null;
  /** PAY-06: invoice-level amounts chosen by staff (OQ-114); null or absent allocates oldest due first (BR-PAY-04). */
  readonly allocations?: readonly ManualAllocation[] | null;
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

interface IdempotencyKeyInput {
  readonly key: string;
  readonly requestHash: string;
}

// ---------- Views (paise as JSON integers, ids, dates and states; ADR-0008: the number is display data only) ----------

export interface PaymentAllocationDto {
  readonly invoiceId: string;
  readonly amountMinor: number;
  readonly lines: readonly { readonly lineId: string; readonly amountMinor: number }[];
}

export interface PaymentApprovalDto {
  readonly kind: ApprovalKind;
  readonly decision: 'approved' | 'rejected' | null;
  readonly reason: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
}

export interface ReceiptRefDto {
  readonly id: string;
  /** Display only (ADR-0008). */
  readonly number: string;
  readonly state: ReceiptRow['state'];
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
  readonly receipt: ReceiptRefDto | null;
  readonly postedAt: string | null;
  readonly createdAt: string;
  readonly version: number;
  /**
   * OQ-125 (F11): on a record response only, when this non-cash payment's mode and reference match other payments of the
   * property that were not rejected. A warning: the payment is recorded all the same.
   */
  readonly duplicateReference?: { readonly paymentIds: readonly string[] };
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
});

const approvalDto = (a: PaymentApprovalRow): PaymentApprovalDto => ({
  kind: a.kind,
  decision: a.decision,
  reason: a.reason,
  decidedBy: a.decidedBy,
  decidedAt: a.decidedAt ? a.decidedAt.toISOString() : null,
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
  },
): PaymentDto {
  const allocated = rel.allocations.reduce((sum, a) => sum + a.amountMinor, 0n);
  const posted = row.postedAt !== null;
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
    advanceMinor: posted ? toMinor(row.amountMinor - allocated) : 0,
    allocations: rel.allocations.map(allocationDto),
    approvals: rel.approvals.map(approvalDto),
    receipt: receiptRef(rel.receipt),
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
  allocations: allocations.map(allocationDto),
  receipt: receiptRef(receipt),
});

// ---------- Pure helpers ----------

/** Slice 1 note (OQ-105, OQ-106): every role the user holds on the property (tenant-wide roles included). */
export function rolesOnProperty(actor: Actor, tenantId: string, propertyId: string): TenantRole[] {
  return [...new Set(coveringGrants(actor, { tenantId, propertyId }).map((g) => g.role))];
}

/**
 * OQ-114 / BR-PAY-04: an open invoice as the allocation reads it. Each line carries its gross amount (amount plus tax); a charge
 * line carries its charge-head priority (none for ad-hoc and opening lines without one), the round-off line none. The number
 * order (year, then sequence) breaks ties after the due date and is never an identifier.
 */
export function allocationInvoiceOf(invoice: InvoiceRow, lines: readonly InvoiceLineRow[]): AllocationInvoice {
  return {
    invoiceId: invoice.id,
    numberOrder: (invoice.financialYear ?? 0) * 1_000_000 + (invoice.sequenceNo ?? 0),
    dueDate: invoice.dueDate,
    totalMinor: invoice.totalMinor,
    settledMinor: invoice.amountPaidMinor,
    lines: lines.map((l) => ({
      lineId: l.id,
      kind: l.kind,
      position: l.position,
      priority: l.kind === 'round_off' ? null : (l.allocationPriority ?? null),
      amountMinor: l.amountMinor + l.taxMinor,
    })),
  };
}

const MAX_MINOR = 9_007_199_254_740_991n;
const invalid = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);
const OFFLINE_NON_CHEQUE: readonly OfflineNonChequeMode[] = ['cash', 'bank_transfer', 'upi', 'demand_draft'];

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

/** The checks that need no row: amount, mode, date not in the property-local future, manual allocation shape. */
function precheck(input: RecordOfflinePaymentInput, today: LocalDate): DomainError | null {
  if (typeof input.amountMinor !== 'bigint' || input.amountMinor < 1n || input.amountMinor > MAX_MINOR)
    return invalid('amountMinor', 'must be a positive whole number of paise up to 2^53-1');
  if (!OFFLINE_NON_CHEQUE.includes(input.mode))
    return invalid('mode', 'must be cash, bank_transfer, upi or demand_draft');
  if (daysBetween(input.paymentDate, today) < 0) return invalid('paymentDate', 'cannot be in the future');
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
  const invoices = open.map((o) => allocationInvoiceOf(o.invoice, o.lines));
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
async function postPayment(
  tx: ReceivablesTx,
  ctx: PostingContext,
  gate: PostingGate,
  tokens: ReceiptTokenIssuer,
  payment: PaymentRow,
  account: AccountRow,
  onStale: 'validation' | 'conflict',
  override?: AllocationOverride,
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
  const invoices = open.map((o) => allocationInvoiceOf(o.invoice, o.lines));
  const manual = override === undefined ? payment.manualAllocation : override === 'oldest_due' ? null : override;
  const chosen = manual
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
  const effects = must(
    paymentEffects({
      amountMinor: payment.amountMinor,
      allocation,
      invoices: open.map((o) => ({
        invoiceId: o.invoice.id,
        totalMinor: o.invoice.totalMinor,
        paidMinor: o.invoice.amountPaidMinor,
        state: o.invoice.status,
      })),
    }),
  );
  const byId = new Map(open.map((o) => [o.invoice.id, o.invoice] as const));
  for (const e of effects.invoices) {
    const invoice = byId.get(e.invoiceId);
    if (!invoice) abort(domainError('INVALID_STATE', 'An allocated invoice is missing'));
    const saved = await tx.invoices.update(
      { ...invoice, status: e.stateAfter, amountPaidMinor: e.paidAfterMinor, version: invoice.version + 1 },
      invoice.version,
    );
    if (!saved) abort(versionConflict());
  }
  const allocations: PaymentAllocationRow[] = allocation.invoices.map((a) => ({
    id: ctx.ids.next(),
    paymentId: payment.id,
    accountId: account.id,
    invoiceId: a.invoiceId,
    amountMinor: a.amountMinor,
    lines: a.lines,
    provisional: false,
    reversesId: null,
    createdAt: now,
  }));
  if (allocations.length > 0) await tx.payments.insertAllocations(allocations);
  // OQ-71 / BR-MNY-04: one ledger row with both deltas; the caches follow it in the same transaction.
  const next = must(
    nextLedgerEntry(
      { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor },
      effects.ledger,
    ),
  );
  await tx.ledger.append({
    accountId: account.id,
    seq: next.seq,
    businessDate: today,
    entryType: 'payment_received',
    refType: 'payment',
    balanceDelta: effects.ledger.balanceDelta,
    advanceDelta: effects.ledger.advanceDelta,
    balanceAfter: next.balanceAfter,
    advanceAfter: next.advanceAfter,
    refId: payment.id,
  });
  await tx.accounts.advance(account.id, {
    balance: next.balanceAfter,
    advance: next.advanceAfter,
    ledgerSeq: next.seq,
  });
  if (effects.advanceMinor > 0n)
    await tx.credit.insertLot({
      id: ctx.ids.next(),
      accountId: account.id,
      creditOn: today,
      originalMinor: effects.advanceMinor,
      origin: 'payment_overpayment',
      refType: 'payment',
      refId: payment.id,
    });
  // RCT-02 / BR-MNY-05: the receipt series row is the last lock; the number is taken here and nowhere else.
  const startYear = seriesStartYear(financialYearOf(today, gate.settings.financialYearStartMonth));
  const series = await receiptSeriesFor(tx, ctx, gate.entity, startYear);
  const receiptId = ctx.ids.next();
  const token = await tokens.issue(receiptId);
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
    state: 'issued',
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
      invoices: effects.invoices.map((e) => e.invoiceId),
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
  const succeeded: PaymentSucceededPayload = {
    paymentId: payment.id,
    accountId: account.id,
    collectingEntityId: gate.entity.id,
    channel: payment.channel,
    mode: payment.mode,
    paymentDate: payment.paymentDate,
    amountMinor: payment.amountMinor.toString(),
    allocatedMinor: effects.allocatedMinor.toString(),
    advanceMinor: effects.advanceMinor.toString(),
    allocations: effects.invoices.map((e) => ({
      invoiceId: e.invoiceId,
      amountMinor: e.amountMinor.toString(),
      state: e.stateAfter as 'partially_paid' | 'paid',
    })),
    receiptId: receipt.id,
  };
  await tx.outbox.append({
    type: PAYMENT_SUCCEEDED,
    tenantId: ctx.tenantId,
    propertyId: ctx.propertyId,
    aggregateId: payment.id,
    payload: succeeded,
  });
  const issued: ReceiptIssuedPayload = {
    receiptId: receipt.id,
    paymentId: payment.id,
    accountId: account.id,
    state: 'issued',
    amountMinor: payment.amountMinor.toString(),
    issueDate: today,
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

const reused = () =>
  err(appError(AppErrorCodes.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request'));

export class PaymentService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly tokens: ReceiptTokenIssuer,
    private readonly facts: ConsumerFactsPort,
  ) {}

  /** The payment with its allocations, approvals and receipt, read in the caller's transaction. */
  private async detail(tx: ReceivablesTx, row: PaymentRow): Promise<PaymentDto> {
    const [allocations, approvals, receipts] = await Promise.all([
      tx.payments.allocationsOf([row.id]),
      tx.payments.approvalsOf([row.id]),
      tx.receipts.ofPayments([row.id]),
    ]);
    return paymentView(row, {
      allocations: allocations.get(row.id) ?? [],
      approvals: approvals.get(row.id) ?? [],
      receipt: receipts.get(row.id) ?? null,
    });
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
    const bad = precheck(input, localDateInZone(this.d.clock.now(), e.value.timezone));
    if (bad) return err(bad);
    const replayed = await this.replay<PaymentDto>(e.value, propertyId, actor, idem);
    if (replayed.hit) return replayed.result;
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
              const now = this.d.clock.now();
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
                instrumentUploadKey: null,
                recordedBy: actor.userId,
                cashLimitMinor: settings.frontDeskCashLimitMinor,
                backdateLimitDays: settings.backdateLimitDays,
                manualAllocation: input.allocations && input.allocations.length > 0 ? input.allocations : null,
                postedAt: plan.initialState === 'success' ? now : null,
                createdAt: now,
                version: 1,
              };
              // OQ-125 (F11): a repeated non-cash reference is a warning, compared inside this transaction.
              const referenceKey = referenceKeyOf(row.mode, row.reference);
              const duplicates = referenceKey ? await tx.payments.duplicateReferences(row.mode, referenceKey) : [];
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
                },
              });
              if (plan.initialState === 'pending_confirmation') {
                // Architect M4: the recorded allocation is checked now, under the account and invoice locks.
                if (row.manualAllocation)
                  await validatePendingAllocation(tx, account, row.amountMinor, row.manualAllocation);
                // BR-PAY-07 / ADR-0011: no allocation, number, ledger row or receipt while it waits.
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
              const view = await this.detail(tx, row);
              fresh = duplicates.length > 0 ? { ...view, duplicateReference: { paymentIds: duplicates } } : view;
              return { status: 201, body: fresh };
            },
          );
          const body = written.replayed ? (written.body as PaymentDto) : (fresh as PaymentDto | null);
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
              // Architect m9: the machine is chosen by channel and mode (offline non-cheque in slice 2).
              must(decisionTransition(payment, 'confirm'));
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
              const next: PaymentRow = release
                ? { ...payment, state: 'success', postedAt: now, version: payment.version + 1 }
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
                  after: { state: 'success' },
                });
                await postPayment(tx, ctx, gate, this.tokens, next, account, 'conflict', input.allocation);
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
          // Architect m9: the machine is chosen by channel and mode (offline non-cheque in slice 2).
          must(decisionTransition(payment, 'reject'));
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

  /** API-08: the payments of the property, newest first, filtered by account and state. */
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
      const [allocations, approvals, receipts] = await Promise.all([
        tx.payments.allocationsOf(ids),
        tx.payments.approvalsOf(ids),
        tx.receipts.ofPayments(ids),
      ]);
      const items = page.items.map((p) =>
        paymentView(p, {
          allocations: allocations.get(p.id) ?? [],
          approvals: approvals.get(p.id) ?? [],
          receipt: receipts.get(p.id) ?? null,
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
          return ok(await this.detail(tx, row));
        }),
      ),
    );
  }

  /** RCT-01: the receipts of the property, newest first (no number filter in slice 2; ADR-0008 A1 search is slice 7). */
  async listReceipts(
    actor: Actor,
    propertyId: string,
    request: PageRequest,
    filter: ReceiptFilter,
    meta: RequestMeta,
  ): R<Page<ReceiptDto>> {
    const e = await enter(this.d, actor, propertyId, 'receipt:read', meta, { type: 'receipt' });
    if (!e.ok) return e;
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
