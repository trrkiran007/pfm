import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  ChequeStatusChangeRow,
  InstrumentUploadRow,
  InvoiceLineRow,
  ManualAllocation,
  OpenInvoice,
  PaymentAllocationRow,
  PaymentApprovalRow,
  ReversalRequestRow,
  PaymentFilter,
  PaymentLotRow,
  PaymentRepository,
  PaymentRow,
  ReceiptFilter,
  ReceiptRepository,
  ReceiptRow,
  SealedReceiptToken,
  VisibleAccountFacts,
} from '@propsquare/application-receivables';
import type { ApprovalKind, ConvenienceFeeMethod, PaymentState, ReceiptState } from '@propsquare/domain-receivables';
import type { PoolClient } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import {
  idOfCursor,
  INVOICE_COLUMNS,
  NUMBER_MATCH,
  pageOf,
  toInvoice,
  type InvoiceDbRow,
} from './invoice-repositories';

/**
 * I5 slice 2 (PAY-04, PAY-06, RCT-01, RCT-02, BR-PAY-08; migrations 0050 and 0051): payments, their allocations and approvals,
 * and receipts. Each statement runs on the transaction's own connection and names the tenant and the property beside RLS
 * (ADR-0004). Money is bigint paise (BR-MNY-01): written as digit strings, read as BigInt by the pool; JSON amounts are digit
 * strings. Lists are keyset pages by id, newest first (UUID v7 ids order by creation).
 */

const m = (v: bigint): string => v.toString();

interface PaymentDbRow {
  id: string;
  tenant_id: string;
  property_id: string;
  account_id: string;
  collecting_entity_id: string;
  channel: PaymentRow['channel'];
  mode: PaymentRow['mode'];
  state: PaymentState;
  amount_minor: bigint;
  payment_date: string;
  reference: string | null;
  bank_name: string | null;
  instrument_upload_key: string | null;
  recorded_by: string | null;
  cash_limit_minor: bigint | null;
  backdate_limit_days: number | null;
  manual_allocation: { invoiceId: string; amountMinor: string }[] | null;
  cheque_number: string | null;
  cheque_date: string | null;
  credit_on_receipt: boolean | null;
  gateway_credential_id: string | null;
  gateway_order_id: string | null;
  gateway_payment_id: string | null;
  order_invoice_ids: string[] | null;
  purpose: 'invoices' | 'booking' | null;
  booking_reference: string | null;
  opened_by: 'staff' | 'consumer' | null;
  capture_review: 'amount_mismatch' | 'second_capture' | null;
  convenience_fee_minor: bigint;
  convenience_fee_method: ConvenienceFeeMethod | null;
  captured_method: string | null;
  posted_at: Date | null;
  created_at: Date;
  version: number;
}

const PAYMENT_COLUMNS = `p.id, p.tenant_id, p.property_id, p.account_id, p.collecting_entity_id, p.channel, p.mode, p.state,
  p.amount_minor, p.payment_date::text AS payment_date, p.reference, p.bank_name, p.instrument_upload_key, p.recorded_by,
  p.cash_limit_minor, p.backdate_limit_days, p.manual_allocation, p.cheque_number, p.cheque_date::text AS cheque_date,
  p.credit_on_receipt, p.gateway_credential_id, p.gateway_order_id, p.gateway_payment_id, p.order_invoice_ids, p.purpose,
  p.booking_reference, p.opened_by, p.capture_review, p.convenience_fee_minor, p.convenience_fee_method, p.captured_method,
  p.posted_at, p.created_at, p.version`;

const toPayment = (r: PaymentDbRow): PaymentRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  propertyId: r.property_id,
  accountId: r.account_id,
  collectingEntityId: r.collecting_entity_id,
  channel: r.channel,
  mode: r.mode,
  state: r.state,
  amountMinor: r.amount_minor,
  paymentDate: r.payment_date as LocalDate,
  reference: r.reference,
  bankName: r.bank_name,
  instrumentUploadKey: r.instrument_upload_key,
  recordedBy: r.recorded_by,
  cashLimitMinor: r.cash_limit_minor,
  backdateLimitDays: r.backdate_limit_days,
  manualAllocation: r.manual_allocation
    ? r.manual_allocation.map((a): ManualAllocation => ({ invoiceId: a.invoiceId, amountMinor: BigInt(a.amountMinor) }))
    : null,
  chequeNumber: r.cheque_number,
  chequeDate: r.cheque_date as LocalDate | null,
  creditOnReceipt: r.credit_on_receipt,
  gatewayCredentialId: r.gateway_credential_id,
  gatewayOrderId: r.gateway_order_id,
  gatewayPaymentId: r.gateway_payment_id,
  orderInvoiceIds: r.order_invoice_ids,
  purpose: r.purpose,
  bookingReference: r.booking_reference,
  openedBy: r.opened_by,
  captureReview: r.capture_review,
  // I5 slice 9 (PAY-09, migration 0080): present only when the payer bore a fee, so every other row reads exactly as before.
  ...(r.convenience_fee_minor > 0n
    ? { convenienceFeeMinor: r.convenience_fee_minor, convenienceFeeMethod: r.convenience_fee_method }
    : {}),
  // I5 slice 9 fix (C1, migration 0088): present only once a capture recorded a method.
  ...(r.captured_method ? { capturedMethod: r.captured_method } : {}),
  postedAt: r.posted_at,
  createdAt: r.created_at,
  version: r.version,
});

interface StatusChangeDbRow {
  id: string;
  payment_id: string;
  from_state: PaymentState | null;
  to_state: PaymentState;
  status_date: string;
  reason: string | null;
  bounce_charge_outcome: ChequeStatusChangeRow['bounceChargeOutcome'];
  bounce_charge_invoice_id: string | null;
  created_by: string | null;
  created_at: Date;
}

interface ReceiptDbRow {
  id: string;
  tenant_id: string;
  property_id: string;
  payment_id: string;
  account_id: string;
  collecting_entity_id: string;
  number_series_id: string;
  sequence_no: number;
  number: string;
  financial_year: number;
  state: ReceiptState;
  amount_minor: bigint;
  issue_date: string;
  issued_at: Date;
  token_hmac: Buffer;
  verification_hmac_key_version: number;
  payment_date: string;
  payment_state: PaymentState | null;
  cancelled_at: Date | null;
  created_at: Date;
  version: number;
}

// OQ-120: the sealed token copy is never selected here (the renderer port reads it); OQ-123: the payment date is shown.
const RECEIPT_COLUMNS = `r.id, r.tenant_id, r.property_id, r.payment_id, r.account_id, r.collecting_entity_id, r.number_series_id,
  r.sequence_no, r.number, r.financial_year, r.state, r.amount_minor, r.issue_date::text AS issue_date, r.issued_at, r.token_hmac,
  r.verification_hmac_key_version,
  (SELECT p.payment_date::text FROM receivables.payment p
    WHERE p.id = r.payment_id AND p.tenant_id = r.tenant_id AND p.property_id = r.property_id) AS payment_date,
  (SELECT p.state FROM receivables.payment p
    WHERE p.id = r.payment_id AND p.tenant_id = r.tenant_id AND p.property_id = r.property_id) AS payment_state,
  r.cancelled_at, r.created_at, r.version`;

const toReceipt = (r: ReceiptDbRow): ReceiptRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  propertyId: r.property_id,
  paymentId: r.payment_id,
  accountId: r.account_id,
  collectingEntityId: r.collecting_entity_id,
  numberSeriesId: r.number_series_id,
  sequenceNo: r.sequence_no,
  number: r.number,
  financialYear: r.financial_year,
  state: r.state,
  amountMinor: r.amount_minor,
  issueDate: r.issue_date as LocalDate,
  issuedAt: r.issued_at,
  tokenHmac: new Uint8Array(r.token_hmac),
  tokenHmacKeyVersion: r.verification_hmac_key_version,
  paymentDate: r.payment_date as LocalDate,
  // I5 slice 5 (RCT-06): read with the receipt so a cancelled one names its cause.
  ...(r.payment_state ? { paymentState: r.payment_state } : {}),
  // I5 slice 6 (RCT-06): the PDF prints the property-local day of the cancellation.
  cancelledAt: r.cancelled_at,
  createdAt: r.created_at,
  version: r.version,
});

/** A newest-first keyset page: the cursor is the last id shown; the next page continues below it. */
const newestFirst = (cursor: string | undefined) => idOfCursor(cursor);

export class PgPaymentRepository implements PaymentRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async insert(row: PaymentRow): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.payment (
         id, tenant_id, property_id, account_id, collecting_entity_id, channel, mode, state, amount_minor, payment_date,
         reference, bank_name, instrument_upload_key, recorded_by, cash_limit_minor, backdate_limit_days, manual_allocation,
         posted_at, created_at, created_by, updated_by, cheque_number, cheque_date, credit_on_receipt, gateway_credential_id,
         gateway_order_id, gateway_payment_id, order_invoice_ids, purpose, booking_reference, opened_by, capture_review,
         convenience_fee_minor, convenience_fee_method)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $20, $21, $22, $23,
               $24, $25, $26, $27, $28, $29, $30, $31, $32, $33)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.accountId,
        row.collectingEntityId,
        row.channel,
        row.mode,
        row.state,
        m(row.amountMinor),
        row.paymentDate,
        row.reference,
        row.bankName,
        row.instrumentUploadKey,
        row.recordedBy,
        row.cashLimitMinor === null ? null : m(row.cashLimitMinor),
        row.backdateLimitDays,
        row.manualAllocation
          ? JSON.stringify(row.manualAllocation.map((a) => ({ invoiceId: a.invoiceId, amountMinor: m(a.amountMinor) })))
          : null,
        row.postedAt,
        row.createdAt,
        this.actorId,
        row.chequeNumber ?? null,
        row.chequeDate ?? null,
        row.creditOnReceipt ?? null,
        row.gatewayCredentialId ?? null,
        row.gatewayOrderId ?? null,
        row.gatewayPaymentId ?? null,
        row.orderInvoiceIds ? JSON.stringify(row.orderInvoiceIds) : null,
        row.purpose ?? null,
        row.bookingReference ?? null,
        row.openedBy ?? null,
        row.captureReview ?? null,
        m(row.convenienceFeeMinor ?? 0n),
        (row.convenienceFeeMinor ?? 0n) > 0n ? (row.convenienceFeeMethod ?? null) : null,
      ],
    );
  }

  /**
   * I5 slice 4 (PAY-03, OQ-107; fix m11): the order's own online payment for this credential and gateway order in this property
   * (never a capture posted as its own payment), read without a lock.
   */
  async byGatewayOrder(credentialId: string, gatewayOrderId: string): Promise<PaymentRow | null> {
    const { rows } = await this.client.query<PaymentDbRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM receivables.payment p
        WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.gateway_credential_id = $3 AND p.gateway_order_id = $4
          AND p.capture_review IS NULL AND p.deleted_at IS NULL`,
      [this.tenantId, this.propertyId, credentialId, gatewayOrderId],
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }

  /** I6 slice 4 (OQ-247): the one online order of a booking (0097's index), not a capture posted for review; or null. */
  async liveBookingOrder(bookingId: string): Promise<PaymentRow | null> {
    const { rows } = await this.client.query<PaymentDbRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM receivables.payment p
        WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.booking_reference = $3 AND p.purpose = 'booking'
          AND p.channel = 'online' AND p.capture_review IS NULL AND p.deleted_at IS NULL`,
      [this.tenantId, this.propertyId, bookingId],
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }

  /** Fix F13 (owner ruling R14): whether the booking has an online booking order in any state (review captures included). */
  async anyBookingOrder(bookingId: string): Promise<boolean> {
    const { rows } = await this.client.query<{ found: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM receivables.payment p
                       WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.booking_reference = $3
                         AND p.purpose = 'booking' AND p.channel = 'online') AS found`,
      [this.tenantId, this.propertyId, bookingId],
    );
    return rows[0]?.found === true;
  }

  /** I6 slice 6 (BKG-06, OQ-214, migration 0105): the one offline payment of a staff booking in this property, or null. */
  async offlineBookingPayment(bookingId: string): Promise<PaymentRow | null> {
    const { rows } = await this.client.query<PaymentDbRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM receivables.payment p
        WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.booking_reference = $3 AND p.purpose = 'booking'
          AND p.channel = 'offline' AND p.deleted_at IS NULL`,
      [this.tenantId, this.propertyId, bookingId],
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }

  /**
   * I6 slice 6 (BKG-06, API-08): per booking id of this property, its offline payment and that payment's latest receipt, and its
   * live (non-cancelled) booking invoice, in one query (ids only). A booking with none of them is absent.
   */
  async bookingRefsOf(
    bookingIds: readonly string[],
  ): Promise<Map<string, { offlinePaymentId: string | null; receiptId: string | null; invoiceId: string | null }>> {
    const out = new Map<
      string,
      { offlinePaymentId: string | null; receiptId: string | null; invoiceId: string | null }
    >();
    if (bookingIds.length === 0) return out;
    const { rows } = await this.client.query<{
      booking_id: string;
      payment_id: string | null;
      receipt_id: string | null;
      invoice_id: string | null;
    }>(
      `SELECT b.booking_id::text AS booking_id, p.id::text AS payment_id,
              (SELECT r.id::text FROM receivables.receipt r
                WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.payment_id = p.id
                ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS receipt_id,
              (SELECT i.id::text FROM receivables.invoice i
                WHERE i.tenant_id = $1 AND i.property_id = $2 AND i.booking_reference = b.booking_id
                  AND i.status <> 'cancelled' LIMIT 1) AS invoice_id
         FROM unnest($3::uuid[]) AS b(booking_id)
         LEFT JOIN receivables.payment p
           ON p.tenant_id = $1 AND p.property_id = $2 AND p.booking_reference = b.booking_id
          AND p.purpose = 'booking' AND p.channel = 'offline' AND p.deleted_at IS NULL`,
      [this.tenantId, this.propertyId, [...bookingIds]],
    );
    for (const r of rows)
      if (r.payment_id !== null || r.invoice_id !== null)
        out.set(r.booking_id, { offlinePaymentId: r.payment_id, receiptId: r.receipt_id, invoiceId: r.invoice_id });
    return out;
  }

  /** I5 slice 4 fix (BR-PAY-02): the payment of this property that recorded the credential's gateway payment, or null. */
  async byGatewayPayment(credentialId: string, gatewayPaymentId: string): Promise<PaymentRow | null> {
    const { rows } = await this.client.query<PaymentDbRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM receivables.payment p
        WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.gateway_credential_id = $3 AND p.gateway_payment_id = $4
          AND p.deleted_at IS NULL`,
      [this.tenantId, this.propertyId, credentialId, gatewayPaymentId],
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }

  /** I5 slice 4 fix (OQ-141): the gateway payment ids recorded on any payment of the credential's order. */
  async gatewayPaymentIdsOfOrder(credentialId: string, gatewayOrderId: string): Promise<string[]> {
    const { rows } = await this.client.query<{ gateway_payment_id: string }>(
      `SELECT gateway_payment_id FROM receivables.payment
        WHERE tenant_id = $1 AND property_id = $2 AND gateway_credential_id = $3 AND gateway_order_id = $4
          AND gateway_payment_id IS NOT NULL AND deleted_at IS NULL
        ORDER BY id`,
      [this.tenantId, this.propertyId, credentialId, gatewayOrderId],
    );
    return rows.map((r) => r.gateway_payment_id);
  }

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<PaymentRow | null> {
    const { rows } = await this.client.query<PaymentDbRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM receivables.payment p
        WHERE p.id = $1 AND p.tenant_id = $2 AND p.property_id = $3 AND p.deleted_at IS NULL${opts.forUpdate ? ' FOR UPDATE' : ''}`,
      [id, this.tenantId, this.propertyId],
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }

  /** R25 m1: the payments of the given ids in one statement, no row lock. */
  async getMany(ids: readonly string[]): Promise<PaymentRow[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const { rows } = await this.client.query<PaymentDbRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM receivables.payment p
        WHERE p.id = ANY($1::uuid[]) AND p.tenant_id = $2 AND p.property_id = $3 AND p.deleted_at IS NULL`,
      [unique, this.tenantId, this.propertyId],
    );
    return rows.map(toPayment);
  }

  async update(row: PaymentRow, expectedVersion: number): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.payment SET state = $4, posted_at = $5, version = $6, updated_at = now(), updated_by = $7,
              credit_on_receipt = $9, gateway_payment_id = $10, captured_method = COALESCE($11, captured_method)
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND version = $8`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.state,
        row.postedAt,
        row.version,
        this.actorId,
        expectedVersion,
        row.creditOnReceipt ?? null,
        row.gatewayPaymentId ?? null,
        row.capturedMethod ?? null,
      ],
    );
    return rowCount === 1;
  }

  async page(request: PageRequest, filter: PaymentFilter): Promise<Page<PaymentRow>> {
    const { rows } = await this.client.query<PaymentDbRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM receivables.payment p
        WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.deleted_at IS NULL
          AND ($3::uuid IS NULL OR p.id < $3::uuid)
          AND ($4::uuid IS NULL OR p.account_id = $4::uuid)
          AND ($5::text IS NULL OR p.state = $5::text)
          AND ($7::text IS NULL OR p.mode = $7::text)
          -- I5 slice 8 fix (Q5, PAY-07): a waiting reversal request (0070's partial unique index on the undecided request).
          AND ($8::boolean IS NULL OR p.id IN (
            SELECT a.payment_id FROM receivables.payment_approval a
             WHERE a.tenant_id = $1 AND a.property_id = $2 AND a.kind = 'reversal' AND a.decision IS NULL))
        ORDER BY p.id DESC LIMIT $6`,
      [
        this.tenantId,
        this.propertyId,
        newestFirst(request.cursor),
        filter.accountId ?? null,
        filter.state ?? null,
        request.limit + 1,
        filter.mode ?? null,
        filter.reversalRequest === 'pending' ? true : null,
      ],
    );
    return pageOf(rows, request.limit, toPayment);
  }

  async visibleTo(facts: VisibleAccountFacts, request: PageRequest): Promise<Page<PaymentRow>> {
    const { rows } = await this.client.query<PaymentDbRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM receivables.payment p
         JOIN receivables.billable_account a
           ON a.id = p.account_id AND a.tenant_id = p.tenant_id AND a.property_id = p.property_id
        WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.deleted_at IS NULL AND p.posted_at IS NOT NULL
          AND (a.unit_id = ANY($4::uuid[]) OR ($5::uuid IS NOT NULL AND a.member_id = $5::uuid))
          AND ($3::uuid IS NULL OR p.id < $3::uuid)
        ORDER BY p.id DESC LIMIT $6`,
      [
        this.tenantId,
        this.propertyId,
        newestFirst(request.cursor),
        [...facts.unitIds],
        facts.memberId,
        request.limit + 1,
      ],
    );
    return pageOf(rows, request.limit, toPayment);
  }

  async insertApprovals(rows: readonly PaymentApprovalRow[]): Promise<void> {
    for (const a of rows)
      await this.client.query(
        `INSERT INTO receivables.payment_approval (id, tenant_id, property_id, payment_id, kind, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6)`,
        [a.id, this.tenantId, this.propertyId, a.paymentId, a.kind, this.actorId],
      );
  }

  async approvalsOf(paymentIds: readonly string[]): Promise<Map<string, PaymentApprovalRow[]>> {
    const out = new Map<string, PaymentApprovalRow[]>();
    if (paymentIds.length === 0) return out;
    const { rows } = await this.client.query<{
      id: string;
      payment_id: string;
      kind: ApprovalKind;
      decision: 'approved' | 'rejected' | null;
      reason: string | null;
      decided_by: string | null;
      decided_at: Date | null;
    }>(
      `SELECT id, payment_id, kind, decision, reason, decided_by, decided_at FROM receivables.payment_approval
        WHERE tenant_id = $1 AND property_id = $2 AND payment_id = ANY($3::uuid[])
          -- I5 slice 5 (PAY-07): reversal requests have their own read (reversalRequestsOf).
          AND kind <> 'reversal'
        ORDER BY payment_id, CASE kind WHEN 'cash_limit' THEN 1 WHEN 'backdate' THEN 2 ELSE 3 END, id`,
      [this.tenantId, this.propertyId, [...paymentIds]],
    );
    for (const r of rows) {
      const list = out.get(r.payment_id) ?? [];
      list.push({
        id: r.id,
        paymentId: r.payment_id,
        kind: r.kind,
        decision: r.decision,
        reason: r.reason,
        decidedBy: r.decided_by,
        decidedAt: r.decided_at,
      });
      out.set(r.payment_id, list);
    }
    return out;
  }

  /** OQ-07: decides a recording approval (cash limit, back-dating); a reversal request is decided only by decideReversalRequest. */
  async decideApproval(
    id: string,
    decision: { readonly decision: 'approved' | 'rejected'; readonly reason: string | null; readonly decidedAt: Date },
  ): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.payment_approval
          SET decision = $4, reason = $5, decided_by = $6, decided_at = $7, updated_at = now(), updated_by = $6,
              version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND decision IS NULL AND kind <> 'reversal'`,
      [id, this.tenantId, this.propertyId, decision.decision, decision.reason, this.actorId, decision.decidedAt],
    );
    return rowCount === 1;
  }

  /** I5 slice 5 (PAY-07, migration 0070): a reversal request by the acting user, with its reason. */
  async insertReversalRequest(row: {
    readonly id: string;
    readonly paymentId: string;
    readonly reason: string;
  }): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.payment_approval (id, tenant_id, property_id, payment_id, kind, request_reason, created_by,
                                                 updated_by)
       VALUES ($1, $2, $3, $4, 'reversal', $5, $6, $6)`,
      [row.id, this.tenantId, this.propertyId, row.paymentId, row.reason, this.actorId],
    );
  }

  /** I5 slice 5 (PAY-07): the reversal requests of each payment, oldest first (one query). */
  async reversalRequestsOf(paymentIds: readonly string[]): Promise<Map<string, ReversalRequestRow[]>> {
    const out = new Map<string, ReversalRequestRow[]>();
    if (paymentIds.length === 0) return out;
    const { rows } = await this.client.query<{
      id: string;
      payment_id: string;
      request_reason: string;
      created_by: string;
      created_at: Date;
      decision: 'approved' | 'rejected' | null;
      reason: string | null;
      decided_by: string | null;
      decided_at: Date | null;
      version: number;
    }>(
      `SELECT id, payment_id, request_reason, created_by, created_at, decision, reason, decided_by, decided_at, version
         FROM receivables.payment_approval
        WHERE tenant_id = $1 AND property_id = $2 AND payment_id = ANY($3::uuid[]) AND kind = 'reversal'
        ORDER BY payment_id, created_at, id`,
      [this.tenantId, this.propertyId, [...paymentIds]],
    );
    for (const r of rows) {
      const list = out.get(r.payment_id) ?? [];
      list.push({
        id: r.id,
        paymentId: r.payment_id,
        reason: r.request_reason,
        requestedBy: r.created_by,
        requestedAt: r.created_at,
        decision: r.decision,
        decisionReason: r.reason,
        decidedBy: r.decided_by,
        decidedAt: r.decided_at,
        version: r.version,
      });
      out.set(r.payment_id, list);
    }
    return out;
  }

  /** I5 slice 5 (PAY-07, OQ-07): decides an undecided reversal request at its version; false when decided meanwhile or stale. */
  async decideReversalRequest(
    id: string,
    decision: { readonly decision: 'approved' | 'rejected'; readonly reason: string | null; readonly decidedAt: Date },
    expectedVersion: number,
  ): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.payment_approval
          SET decision = $4, reason = $5, decided_by = $6, decided_at = $7, updated_at = now(), updated_by = $6,
              version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND kind = 'reversal' AND decision IS NULL AND version = $8`,
      [
        id,
        this.tenantId,
        this.propertyId,
        decision.decision,
        decision.reason,
        this.actorId,
        decision.decidedAt,
        expectedVersion,
      ],
    );
    return rowCount === 1;
  }

  async insertAllocations(rows: readonly PaymentAllocationRow[]): Promise<void> {
    for (const a of rows)
      await this.client.query(
        `INSERT INTO receivables.payment_allocation (
           id, tenant_id, property_id, account_id, payment_id, invoice_id, amount_minor, line_breakdown, provisional,
           reverses_id, created_at, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
        [
          a.id,
          this.tenantId,
          this.propertyId,
          a.accountId,
          a.paymentId,
          a.invoiceId,
          m(a.amountMinor),
          JSON.stringify(a.lines.map((l) => ({ lineId: l.lineId, amountMinor: m(l.amountMinor) }))),
          a.provisional,
          a.reversesId,
          a.createdAt,
          this.actorId,
        ],
      );
  }

  async allocationsOf(paymentIds: readonly string[]): Promise<Map<string, PaymentAllocationRow[]>> {
    const out = new Map<string, PaymentAllocationRow[]>();
    if (paymentIds.length === 0) return out;
    const { rows } = await this.client.query<{
      id: string;
      payment_id: string;
      account_id: string;
      invoice_id: string;
      amount_minor: bigint;
      line_breakdown: { lineId: string; amountMinor: string }[];
      provisional: boolean;
      reverses_id: string | null;
      created_at: Date;
    }>(
      `SELECT id, payment_id, account_id, invoice_id, amount_minor, line_breakdown, provisional, reverses_id, created_at
         FROM receivables.payment_allocation
        WHERE tenant_id = $1 AND property_id = $2 AND payment_id = ANY($3::uuid[])
        ORDER BY payment_id, created_at, id`,
      [this.tenantId, this.propertyId, [...paymentIds]],
    );
    for (const r of rows) {
      const list = out.get(r.payment_id) ?? [];
      list.push({
        id: r.id,
        paymentId: r.payment_id,
        accountId: r.account_id,
        invoiceId: r.invoice_id,
        amountMinor: r.amount_minor,
        lines: r.line_breakdown.map((l) => ({ lineId: l.lineId, amountMinor: BigInt(l.amountMinor) })),
        provisional: r.provisional,
        reversesId: r.reverses_id,
        createdAt: r.created_at,
      });
      out.set(r.payment_id, list);
    }
    return out;
  }

  async hasAllocations(invoiceId: string): Promise<boolean> {
    const { rows } = await this.client.query<{ n: bigint }>(
      `SELECT COALESCE(SUM(amount_minor), 0)::bigint AS n FROM receivables.payment_allocation
        WHERE tenant_id = $1 AND property_id = $2 AND invoice_id = $3`,
      [this.tenantId, this.propertyId, invoiceId],
    );
    return (rows[0]?.n ?? 0n) > 0n;
  }

  async openInvoicesOf(accountId: string, opts: { readonly lock?: boolean } = {}): Promise<OpenInvoice[]> {
    // ADR-0015: the invoices of the locked account, ascending id, FOR UPDATE; only posted and partially paid ones are open.
    // I5 slice 8 (PAY-06): the read-only allocation preview reads them without a lock (`lock: false`).
    const lock = opts.lock === false ? '' : ' FOR UPDATE';
    const { rows } = await this.client.query<InvoiceDbRow>(
      `SELECT ${INVOICE_COLUMNS} FROM receivables.invoice
        WHERE tenant_id = $1 AND property_id = $2 AND account_id = $3 AND deleted_at IS NULL
          AND status IN ('posted', 'partially_paid')
        ORDER BY id${lock}`,
      [this.tenantId, this.propertyId, accountId],
    );
    if (rows.length === 0) return [];
    const lines = await this.client.query<{
      id: string;
      invoice_id: string;
      position: number;
      kind: 'charge' | 'round_off';
      description: string;
      hsn_sac: string | null;
      tax_rate_bp: number;
      amount_minor: bigint;
      tax_minor: bigint;
      cgst_minor: bigint;
      sgst_minor: bigint;
      charge_head_id: string | null;
      allocation_priority: number | null;
      ledger_code: string | null;
    }>(
      `SELECT id, invoice_id, position, kind, description, hsn_sac, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor,
              charge_head_id, allocation_priority, ledger_code
         FROM receivables.invoice_line
        WHERE tenant_id = $1 AND property_id = $2 AND invoice_id = ANY($3::uuid[])
        ORDER BY invoice_id, position`,
      [this.tenantId, this.propertyId, rows.map((r) => r.id)],
    );
    const byInvoice = new Map<string, InvoiceLineRow[]>();
    for (const l of lines.rows) {
      const list = byInvoice.get(l.invoice_id) ?? [];
      list.push({
        id: l.id,
        invoiceId: l.invoice_id,
        position: l.position,
        kind: l.kind,
        description: l.description,
        hsnSac: l.hsn_sac,
        taxRateBp: BigInt(l.tax_rate_bp),
        amountMinor: l.amount_minor,
        taxMinor: l.tax_minor,
        cgstMinor: l.cgst_minor,
        sgstMinor: l.sgst_minor,
        chargeHeadId: l.charge_head_id,
        allocationPriority: l.allocation_priority,
        ledgerCode: l.ledger_code,
      });
      byInvoice.set(l.invoice_id, list);
    }
    return rows.map((r) => ({ invoice: toInvoice(r), lines: byInvoice.get(r.id) ?? [] }));
  }

  async duplicateReferences(mode: PaymentRow['mode'], referenceKey: string): Promise<string[]> {
    // OQ-125: same property and mode, any state but rejected, reference compared trimmed and case-insensitively.
    const { rows } = await this.client.query<{ id: string }>(
      `SELECT id FROM receivables.payment
        WHERE tenant_id = $1 AND property_id = $2 AND mode = $3 AND state <> 'rejected' AND deleted_at IS NULL
          AND reference IS NOT NULL AND lower(btrim(reference)) = $4
        ORDER BY id`,
      [this.tenantId, this.propertyId, mode, referenceKey],
    );
    return rows.map((r) => r.id);
  }

  async duplicateCheques(bankKey: string, chequeNumberKey: string): Promise<string[]> {
    // OQ-130: same property, cheques in any state but rejected (bounced included); bank trimmed with its inner spaces
    // collapsed and lower-cased, cheque number trimmed and lower-cased.
    const { rows } = await this.client.query<{ id: string }>(
      `SELECT id FROM receivables.payment
        WHERE tenant_id = $1 AND property_id = $2 AND mode = 'cheque' AND state <> 'rejected' AND deleted_at IS NULL
          AND bank_name IS NOT NULL AND cheque_number IS NOT NULL
          AND lower(regexp_replace(btrim(bank_name), '\\s+', ' ', 'g')) = $3 AND lower(btrim(cheque_number)) = $4
        ORDER BY id`,
      [this.tenantId, this.propertyId, bankKey, chequeNumberKey],
    );
    return rows.map((r) => r.id);
  }

  async provisionalOutstanding(invoiceIds: readonly string[]): Promise<Map<string, bigint>> {
    // OQ-05: provisional rows net of their reversals (a cleared or bounced cheque's rows net to zero).
    const out = new Map<string, bigint>();
    if (invoiceIds.length === 0) return out;
    const { rows } = await this.client.query<{ invoice_id: string; held: bigint }>(
      `SELECT invoice_id, SUM(amount_minor)::bigint AS held FROM receivables.payment_allocation
        WHERE tenant_id = $1 AND property_id = $2 AND invoice_id = ANY($3::uuid[]) AND provisional
        GROUP BY invoice_id HAVING SUM(amount_minor) <> 0`,
      [this.tenantId, this.propertyId, [...invoiceIds]],
    );
    for (const r of rows) out.set(r.invoice_id, r.held);
    return out;
  }

  async overpaymentLotsOf(paymentId: string): Promise<PaymentLotRow[]> {
    const { rows } = await this.client.query<{ id: string; original: bigint; remaining: bigint; reversed: boolean }>(
      `SELECT l.id, l.original_minor AS original,
              (l.original_minor - COALESCE((SELECT SUM(a.amount_minor) FROM receivables.credit_application a
                                             WHERE a.lot_id = l.id AND a.tenant_id = l.tenant_id
                                               AND a.property_id = l.property_id), 0))::bigint AS remaining,
              EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id) AS reversed
         FROM receivables.advance_credit l
        WHERE l.tenant_id = $1 AND l.property_id = $2 AND l.origin = 'payment_overpayment' AND l.ref_type = 'payment'
          AND l.ref_id = $3 AND l.deleted_at IS NULL
        ORDER BY l.credit_on, l.id`,
      [this.tenantId, this.propertyId, paymentId],
    );
    return rows.map((r) => ({
      lotId: r.id,
      originalMinor: r.original,
      remainingMinor: r.remaining,
      reversed: r.reversed,
    }));
  }

  async insertStatusChange(row: ChequeStatusChangeRow): Promise<void> {
    // The account is the payment's (composite key, ADR-0015); the actor is this transaction's.
    await this.client.query(
      `INSERT INTO receivables.payment_status_change (
         id, tenant_id, property_id, account_id, payment_id, from_state, to_state, status_date, reason, bounce_charge_outcome,
         bounce_charge_invoice_id, created_at, created_by, updated_by)
       SELECT $1, p.tenant_id, p.property_id, p.account_id, p.id, $5, $6, $7, $8, $9, $10, $11, $12, $12
         FROM receivables.payment p WHERE p.id = $4 AND p.tenant_id = $2 AND p.property_id = $3`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.paymentId,
        row.fromState,
        row.toState,
        row.statusDate,
        row.reason,
        row.bounceChargeOutcome,
        row.bounceChargeInvoiceId,
        row.createdAt,
        this.actorId,
      ],
    );
  }

  async statusHistoryOf(paymentIds: readonly string[]): Promise<Map<string, ChequeStatusChangeRow[]>> {
    const out = new Map<string, ChequeStatusChangeRow[]>();
    if (paymentIds.length === 0) return out;
    const { rows } = await this.client.query<StatusChangeDbRow>(
      `SELECT id, payment_id, from_state, to_state, status_date::text AS status_date, reason, bounce_charge_outcome,
              bounce_charge_invoice_id, created_by, created_at
         FROM receivables.payment_status_change
        WHERE tenant_id = $1 AND property_id = $2 AND payment_id = ANY($3::uuid[])
        ORDER BY payment_id, created_at, id`,
      [this.tenantId, this.propertyId, [...paymentIds]],
    );
    for (const r of rows) {
      const list = out.get(r.payment_id) ?? [];
      list.push({
        id: r.id,
        paymentId: r.payment_id,
        fromState: r.from_state,
        toState: r.to_state,
        statusDate: r.status_date as LocalDate,
        reason: r.reason,
        bounceChargeOutcome: r.bounce_charge_outcome,
        bounceChargeInvoiceId: r.bounce_charge_invoice_id,
        createdBy: r.created_by,
        createdAt: r.created_at,
      });
      out.set(r.payment_id, list);
    }
    return out;
  }

  async insertInstrumentUpload(row: InstrumentUploadRow): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.payment_instrument_upload (
         id, tenant_id, property_id, object_key, content_type, expires_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
      [row.id, this.tenantId, this.propertyId, row.key, row.contentType, row.expiresAt, this.actorId],
    );
  }

  async instrumentUpload(key: string): Promise<{ readonly id: string; readonly used: boolean } | null> {
    const { rows } = await this.client.query<{ id: string; used: boolean }>(
      `SELECT u.id, EXISTS (SELECT 1 FROM receivables.payment p
                             WHERE p.tenant_id = u.tenant_id AND p.property_id = u.property_id
                               AND p.instrument_upload_key = u.object_key) AS used
         FROM receivables.payment_instrument_upload u
        WHERE u.tenant_id = $1 AND u.property_id = $2 AND u.object_key = $3 AND u.deleted_at IS NULL`,
      [this.tenantId, this.propertyId, key],
    );
    return rows[0] ? { id: rows[0].id, used: rows[0].used } : null;
  }
}

export class PgReceiptRepository implements ReceiptRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async insert(row: ReceiptRow, sealed: SealedReceiptToken): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.receipt (
         id, tenant_id, property_id, payment_id, account_id, collecting_entity_id, number_series_id, sequence_no, number,
         financial_year, state, amount_minor, issue_date, issued_at, token_hmac, created_at, created_by, updated_by,
         verification_hmac_key_version, verification_sealed, verification_seal_key_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $17, $18, $19, $20)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.paymentId,
        row.accountId,
        row.collectingEntityId,
        row.numberSeriesId,
        row.sequenceNo,
        row.number,
        row.financialYear,
        row.state,
        m(row.amountMinor),
        row.issueDate,
        row.issuedAt,
        Buffer.from(row.tokenHmac),
        row.createdAt,
        this.actorId,
        row.tokenHmacKeyVersion,
        Buffer.from(sealed.sealed),
        sealed.keyVersion,
      ],
    );
  }

  async get(id: string): Promise<ReceiptRow | null> {
    const { rows } = await this.client.query<ReceiptDbRow>(
      `SELECT ${RECEIPT_COLUMNS} FROM receivables.receipt r
        WHERE r.id = $1 AND r.tenant_id = $2 AND r.property_id = $3 AND r.deleted_at IS NULL`,
      [id, this.tenantId, this.propertyId],
    );
    return rows[0] ? toReceipt(rows[0]) : null;
  }

  /** R25 m1: the receipts of the given ids in one statement. */
  async getMany(ids: readonly string[]): Promise<ReceiptRow[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const { rows } = await this.client.query<ReceiptDbRow>(
      `SELECT ${RECEIPT_COLUMNS} FROM receivables.receipt r
        WHERE r.id = ANY($1::uuid[]) AND r.tenant_id = $2 AND r.property_id = $3 AND r.deleted_at IS NULL`,
      [unique, this.tenantId, this.propertyId],
    );
    return rows.map(toReceipt);
  }

  async ofPayments(paymentIds: readonly string[]): Promise<Map<string, ReceiptRow>> {
    const out = new Map<string, ReceiptRow>();
    if (paymentIds.length === 0) return out;
    const { rows } = await this.client.query<ReceiptDbRow>(
      `SELECT ${RECEIPT_COLUMNS} FROM receivables.receipt r
        WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.payment_id = ANY($3::uuid[]) AND r.deleted_at IS NULL`,
      [this.tenantId, this.propertyId, [...paymentIds]],
    );
    for (const r of rows) out.set(r.payment_id, toReceipt(r));
    return out;
  }

  async page(request: PageRequest, filter: ReceiptFilter): Promise<Page<ReceiptRow>> {
    const { rows } = await this.client.query<ReceiptDbRow>(
      `SELECT ${RECEIPT_COLUMNS} FROM receivables.receipt r
        WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.deleted_at IS NULL
          AND ($3::uuid IS NULL OR r.id < $3::uuid)
          AND ($4::uuid IS NULL OR r.account_id = $4::uuid)
          AND ($5::text IS NULL OR r.state = $5::text)
          AND ($7::text IS NULL OR ${NUMBER_MATCH('r.number', '$7')})
        ORDER BY r.id DESC LIMIT $6`,
      [
        this.tenantId,
        this.propertyId,
        newestFirst(request.cursor),
        filter.accountId ?? null,
        filter.state ?? null,
        request.limit + 1,
        // I5 slice 7 (ADR-0008 A1 and C, OQ-116, OQ-170): an exact match on the display number, with or without its series
        // prefix, inside this property only.
        filter.number ?? null,
      ],
    );
    return pageOf(rows, request.limit, toReceipt);
  }

  async visibleTo(facts: VisibleAccountFacts, request: PageRequest): Promise<Page<ReceiptRow>> {
    const { rows } = await this.client.query<ReceiptDbRow>(
      `SELECT ${RECEIPT_COLUMNS} FROM receivables.receipt r
         JOIN receivables.billable_account a
           ON a.id = r.account_id AND a.tenant_id = r.tenant_id AND a.property_id = r.property_id
        WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.deleted_at IS NULL
          AND (a.unit_id = ANY($4::uuid[]) OR ($5::uuid IS NOT NULL AND a.member_id = $5::uuid))
          AND ($3::uuid IS NULL OR r.id < $3::uuid)
        ORDER BY r.id DESC LIMIT $6`,
      [
        this.tenantId,
        this.propertyId,
        newestFirst(request.cursor),
        [...facts.unitIds],
        facts.memberId,
        request.limit + 1,
      ],
    );
    return pageOf(rows, request.limit, toReceipt);
  }

  async setState(
    id: string,
    next: { readonly state: ReceiptState; readonly cancelledAt: Date | null; readonly cancelledOn: LocalDate | null },
    expectedVersion: number,
  ): Promise<boolean> {
    // 0052 / 0078 column grants: only the state, the cancellation instant and day, the version and the stamp change; never
    // the number. OQ-173: the day is the posting gate's (the business date of the cancellation's ledger entries).
    const { rowCount } = await this.client.query(
      `UPDATE receivables.receipt SET state = $4, cancelled_at = $5, cancelled_on = $8::date, version = version + 1,
              updated_at = now(), updated_by = $6
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND version = $7`,
      [
        id,
        this.tenantId,
        this.propertyId,
        next.state,
        next.cancelledAt,
        this.actorId,
        expectedVersion,
        next.cancelledOn,
      ],
    );
    return rowCount === 1;
  }
}
