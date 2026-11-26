import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  InvoiceLineRow,
  ManualAllocation,
  OpenInvoice,
  PaymentAllocationRow,
  PaymentApprovalRow,
  PaymentFilter,
  PaymentRepository,
  PaymentRow,
  ReceiptFilter,
  ReceiptRepository,
  ReceiptRow,
  SealedReceiptToken,
  VisibleAccountFacts,
} from '@propsquare/application-receivables';
import type { ApprovalKind, PaymentState, ReceiptState } from '@propsquare/domain-receivables';
import type { PoolClient } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import { idOfCursor, INVOICE_COLUMNS, pageOf, toInvoice, type InvoiceDbRow } from './invoice-repositories';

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
  posted_at: Date | null;
  created_at: Date;
  version: number;
}

const PAYMENT_COLUMNS = `p.id, p.tenant_id, p.property_id, p.account_id, p.collecting_entity_id, p.channel, p.mode, p.state,
  p.amount_minor, p.payment_date::text AS payment_date, p.reference, p.bank_name, p.instrument_upload_key, p.recorded_by,
  p.cash_limit_minor, p.backdate_limit_days, p.manual_allocation, p.posted_at, p.created_at, p.version`;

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
  postedAt: r.posted_at,
  createdAt: r.created_at,
  version: r.version,
});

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
  created_at: Date;
  version: number;
}

// OQ-120: the sealed token copy is never selected here (the renderer port reads it); OQ-123: the payment date is shown.
const RECEIPT_COLUMNS = `r.id, r.tenant_id, r.property_id, r.payment_id, r.account_id, r.collecting_entity_id, r.number_series_id,
  r.sequence_no, r.number, r.financial_year, r.state, r.amount_minor, r.issue_date::text AS issue_date, r.issued_at, r.token_hmac,
  r.verification_hmac_key_version,
  (SELECT p.payment_date::text FROM receivables.payment p
    WHERE p.id = r.payment_id AND p.tenant_id = r.tenant_id AND p.property_id = r.property_id) AS payment_date,
  r.created_at, r.version`;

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
         posted_at, created_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $20)`,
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
      ],
    );
  }

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<PaymentRow | null> {
    const { rows } = await this.client.query<PaymentDbRow>(
      `SELECT ${PAYMENT_COLUMNS} FROM receivables.payment p
        WHERE p.id = $1 AND p.tenant_id = $2 AND p.property_id = $3 AND p.deleted_at IS NULL${opts.forUpdate ? ' FOR UPDATE' : ''}`,
      [id, this.tenantId, this.propertyId],
    );
    return rows[0] ? toPayment(rows[0]) : null;
  }

  async update(row: PaymentRow, expectedVersion: number): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.payment SET state = $4, posted_at = $5, version = $6, updated_at = now(), updated_by = $7
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND version = $8`,
      [row.id, this.tenantId, this.propertyId, row.state, row.postedAt, row.version, this.actorId, expectedVersion],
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
        ORDER BY p.id DESC LIMIT $6`,
      [
        this.tenantId,
        this.propertyId,
        newestFirst(request.cursor),
        filter.accountId ?? null,
        filter.state ?? null,
        request.limit + 1,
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

  async decideApproval(
    id: string,
    decision: { readonly decision: 'approved' | 'rejected'; readonly reason: string | null; readonly decidedAt: Date },
  ): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.payment_approval
          SET decision = $4, reason = $5, decided_by = $6, decided_at = $7, updated_at = now(), updated_by = $6,
              version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND decision IS NULL`,
      [id, this.tenantId, this.propertyId, decision.decision, decision.reason, this.actorId, decision.decidedAt],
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

  async openInvoicesOf(accountId: string): Promise<OpenInvoice[]> {
    // ADR-0015: the invoices of the locked account, ascending id, FOR UPDATE; only posted and partially paid ones are open.
    const { rows } = await this.client.query<InvoiceDbRow>(
      `SELECT ${INVOICE_COLUMNS} FROM receivables.invoice
        WHERE tenant_id = $1 AND property_id = $2 AND account_id = $3 AND deleted_at IS NULL
          AND status IN ('posted', 'partially_paid')
        ORDER BY id FOR UPDATE`,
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
        ORDER BY r.id DESC LIMIT $6`,
      [
        this.tenantId,
        this.propertyId,
        newestFirst(request.cursor),
        filter.accountId ?? null,
        filter.state ?? null,
        request.limit + 1,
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
}
