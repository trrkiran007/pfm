import { abort, type Page, type PageRequest } from '@propsquare/application-kernel';
import type {
  AccountParty,
  AccountRepository,
  AccountRow,
  StandingRow,
  VisibleAccountFacts,
  BillToOpenItem,
  BillToSeal,
  InvoiceFilter,
  InvoiceLineRow,
  InvoiceRepository,
  InvoiceRow,
  LedgerRecord,
  LedgerRepository,
  NumberingPort,
  OverdueAccountRow,
} from '@propsquare/application-receivables';
import type { InvoiceState } from '@propsquare/domain-receivables';
import { decryptValue, encryptValue, getOrCreateDataKey, readDataKey } from '@propsquare/infrastructure-audit';
import { checkedCursor, type PoolClient } from '@propsquare/platform';
import { domainError, type IdGenerator, type LocalDate } from '@propsquare/shared-kernel';
import { allocateSeriesNumber, NumberSeriesNotFoundError } from './allocation';
import type {
  BookingChargeRepository,
  BookingChargeRow,
  CreditApplicationRow,
  CreditLotRow,
  CreditRepository,
  CreditReservationRow,
  ReservationRelease,
  OpeningImportRepository,
  OpeningImportRow,
} from '@propsquare/application-receivables';

/**
 * The receivables adapters of I4 slice 2 (ADR-0015 addendum B, ADR-0014). Each runs on the transaction's own connection,
 * names the tenant and the property in every statement (beside RLS, ADR-0004), and states its lock in the statement.
 * Money is bigint paise (BR-MNY-01): values are written as decimal strings and read as BigInt by the pool.
 */

const cursorOf = (id: string) => Buffer.from(id).toString('base64url');
export const idOfCursor = (cursor: string | undefined): string | null =>
  cursor ? (checkedCursor([Buffer.from(cursor, 'base64url').toString('utf8')], ['uuid'])?.[0] ?? null) : null;

export function pageOf<R extends { id: string }, T>(rows: R[], limit: number, map: (row: R) => T): Page<T> {
  const shown = rows.slice(0, limit);
  const last = shown[shown.length - 1];
  return { items: shown.map(map), nextCursor: rows.length > limit && last ? cursorOf(last.id) : null };
}

const m = (v: bigint): string => v.toString();

interface AccountDbRow {
  id: string;
  tenant_id: string;
  property_id: string;
  unit_id: string | null;
  member_id: string | null;
  balance_minor: bigint;
  advance_balance_minor: bigint;
  ledger_seq: bigint;
  version: number;
}

const toAccount = (r: AccountDbRow): AccountRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  propertyId: r.property_id,
  unitId: r.unit_id,
  memberId: r.member_id,
  balanceMinor: r.balance_minor,
  advanceBalanceMinor: r.advance_balance_minor,
  ledgerSeq: Number(r.ledger_seq),
  version: r.version,
});

const ACCOUNT_COLUMNS = `id, tenant_id, property_id, unit_id, member_id, balance_minor, advance_balance_minor, ledger_seq, version`;

/** BIL-03 / OQ-64 / ADR-0015: billable accounts of one property, created when absent and locked in ascending id. */
export class PgAccountRepository implements AccountRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly ids: IdGenerator,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async lockParties(parties: readonly AccountParty[]): Promise<AccountRow[]> {
    // The ids are sorted: the missing accounts are inserted in one order whoever names them first, so two transactions
    // cannot wait on each other's inserts (a deadlock that ascending row locks alone would not prevent).
    const unitIds = parties
      .filter((p) => p.kind === 'unit')
      .map((p) => p.id)
      .sort();
    const memberIds = parties
      .filter((p) => p.kind === 'member')
      .map((p) => p.id)
      .sort();
    // A concurrent creation converges on one row: the partial unique index is the conflict target, and nothing else is.
    // I4 slice 5 (carried): one statement per kind of party for the whole batch, never one per account.
    if (unitIds.length > 0)
      await this.client.query(
        `INSERT INTO receivables.billable_account (id, tenant_id, property_id, unit_id, created_by, updated_by)
         SELECT t.id, $1, $2, t.unit_id, $3, $3
           FROM unnest($4::uuid[], $5::uuid[]) AS t(id, unit_id)
          ORDER BY t.unit_id
         ON CONFLICT (tenant_id, property_id, unit_id) WHERE unit_id IS NOT NULL DO NOTHING`,
        [this.tenantId, this.propertyId, this.actorId, unitIds.map(() => this.ids.next()), unitIds],
      );
    if (memberIds.length > 0)
      await this.client.query(
        `INSERT INTO receivables.billable_account (id, tenant_id, property_id, member_id, created_by, updated_by)
         SELECT t.id, $1, $2, t.member_id, $3, $3
           FROM unnest($4::uuid[], $5::uuid[]) AS t(id, member_id)
          ORDER BY t.member_id
         ON CONFLICT (tenant_id, property_id, member_id) WHERE member_id IS NOT NULL DO NOTHING`,
        [this.tenantId, this.propertyId, this.actorId, memberIds.map(() => this.ids.next()), memberIds],
      );
    // ORDER BY id before FOR UPDATE: the rows are locked in ascending id, whatever order the caller named them (ADR-0015).
    const { rows } = await this.client.query<AccountDbRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM receivables.billable_account
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL
          AND (unit_id = ANY($3::uuid[]) OR member_id = ANY($4::uuid[]))
        ORDER BY id FOR UPDATE`,
      [this.tenantId, this.propertyId, unitIds, memberIds],
    );
    return rows.map(toAccount);
  }

  async peekParties(parties: readonly AccountParty[]): Promise<AccountRow[]> {
    const unitIds = parties.filter((p) => p.kind === 'unit').map((p) => p.id);
    const memberIds = parties.filter((p) => p.kind === 'member').map((p) => p.id);
    if (unitIds.length + memberIds.length === 0) return [];
    const { rows } = await this.client.query<AccountDbRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM receivables.billable_account
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL
          AND (unit_id = ANY($3::uuid[]) OR member_id = ANY($4::uuid[]))
        ORDER BY id`,
      [this.tenantId, this.propertyId, unitIds, memberIds],
    );
    return rows.map(toAccount);
  }

  async standingOf(
    parties: readonly AccountParty[],
    today: LocalDate,
    opts: { readonly timeoutMs: number },
  ): Promise<StandingRow[]> {
    const unitIds = parties.filter((p) => p.kind === 'unit').map((p) => p.id);
    const memberIds = parties.filter((p) => p.kind === 'member').map((p) => p.id);
    if (unitIds.length + memberIds.length === 0) return [];
    // Fix F3 (OQ-219): the read is read only and the database cancels it just under the caller's deadline (statement and lock
    // timeout, transaction-local, bound values), so a late read stops working instead of running on unseen.
    const timeout = `${Math.max(1, Math.trunc(opts.timeoutMs))}ms`;
    try {
      await this.client.query('SET TRANSACTION READ ONLY');
      await this.client.query(
        `SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $1, true)`,
        [timeout],
      );
      // I6 slice 7 (BR-BKG-06, OQ-219): one statement for the batch; the open invoices come from the 0106 partial index.
      const { rows } = await this.client.query<{
        account_id: string;
        unit_id: string | null;
        member_id: string | null;
        due_date: string | null;
        status: InvoiceState | null;
        total_minor: string | null;
        amount_paid_minor: string | null;
      }>(
        `SELECT a.id AS account_id, a.unit_id, a.member_id, i.due_date::text AS due_date, i.status,
                i.total_minor::text AS total_minor, i.amount_paid_minor::text AS amount_paid_minor
           FROM receivables.billable_account a
           LEFT JOIN receivables.invoice i
             ON i.tenant_id = a.tenant_id AND i.property_id = a.property_id AND i.account_id = a.id
            AND i.status IN ('posted', 'partially_paid') AND i.deleted_at IS NULL AND i.due_date < $5::date
          WHERE a.tenant_id = $1 AND a.property_id = $2 AND a.deleted_at IS NULL
            AND (a.unit_id = ANY($3::uuid[]) OR a.member_id = ANY($4::uuid[]))
          ORDER BY a.id, i.due_date`,
        [this.tenantId, this.propertyId, unitIds, memberIds, today],
      );
      const out = new Map<
        string,
        {
          accountId: string;
          unitId: string | null;
          memberId: string | null;
          invoices: StandingRow['invoices'][number][];
        }
      >();
      for (const r of rows) {
        let acc = out.get(r.account_id);
        if (!acc) {
          acc = { accountId: r.account_id, unitId: r.unit_id, memberId: r.member_id, invoices: [] };
          out.set(r.account_id, acc);
        }
        if (r.due_date !== null && r.status !== null)
          acc.invoices.push({
            dueDate: r.due_date as LocalDate,
            status: r.status,
            totalMinor: BigInt(r.total_minor ?? '0'),
            amountPaidMinor: BigInt(r.amount_paid_minor ?? '0'),
          });
      }
      return [...out.values()];
    } catch (e) {
      // 57014 statement timeout (query_canceled), 55P03 lock timeout: a TimeoutError, never the driver's error (it holds values).
      const code = (e as { code?: string }).code;
      if (code === '57014' || code === '55P03') {
        const timedOut = new Error('the account standing read timed out');
        timedOut.name = 'TimeoutError';
        throw timedOut;
      }
      throw e;
    }
  }

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<AccountRow | null> {
    const { rows } = await this.client.query<AccountDbRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM receivables.billable_account
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND deleted_at IS NULL${opts.forUpdate ? ' FOR UPDATE' : ''}`,
      [id, this.tenantId, this.propertyId],
    );
    return rows[0] ? toAccount(rows[0]) : null;
  }

  async getMany(ids: readonly string[], opts: { forUpdate?: boolean } = {}): Promise<AccountRow[]> {
    if (ids.length === 0) return [];
    const { rows } = await this.client.query<AccountDbRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM receivables.billable_account
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL AND id = ANY($3::uuid[])
        ORDER BY id${opts.forUpdate ? ' FOR UPDATE' : ''}`,
      [this.tenantId, this.propertyId, [...ids].sort()],
    );
    return rows.map(toAccount);
  }

  async visibleTo(facts: VisibleAccountFacts, request: PageRequest): Promise<Page<AccountRow>> {
    const after = idOfCursor(request.cursor);
    const { rows } = await this.client.query<AccountDbRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM receivables.billable_account
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL
          AND (unit_id = ANY($4::uuid[]) OR ($5::uuid IS NOT NULL AND member_id = $5::uuid))
          AND ($3::uuid IS NULL OR id > $3::uuid)
        ORDER BY id LIMIT $6`,
      [this.tenantId, this.propertyId, after, [...facts.unitIds], facts.memberId, request.limit + 1],
    );
    return pageOf(rows, request.limit, toAccount);
  }

  async page(request: PageRequest): Promise<Page<AccountRow>> {
    const after = idOfCursor(request.cursor);
    const { rows } = await this.client.query<AccountDbRow>(
      `SELECT ${ACCOUNT_COLUMNS} FROM receivables.billable_account
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR id > $3::uuid)
        ORDER BY id LIMIT $4`,
      [this.tenantId, this.propertyId, after, request.limit + 1],
    );
    return pageOf(rows, request.limit, toAccount);
  }

  async advance(id: string, next: { balance: bigint; advance: bigint; ledgerSeq: number }): Promise<void> {
    // m5: the row must be this property's account; a write that hits no row is an error, never a silent no-op.
    const { rowCount } = await this.client.query(
      `UPDATE receivables.billable_account
          SET balance_minor = $4, advance_balance_minor = $5, ledger_seq = $6,
              updated_at = now(), updated_by = $7, version = version + 1
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3`,
      [id, this.tenantId, this.propertyId, m(next.balance), m(next.advance), next.ledgerSeq, this.actorId],
    );
    if (rowCount !== 1) throw new Error('the billable account of this write is missing for this property (m5)');
  }
}

export interface InvoiceDbRow {
  id: string;
  tenant_id: string;
  property_id: string;
  account_id: string;
  number_series_id: string | null;
  sequence_no: number | null;
  number: string | null;
  financial_year: number | null;
  collecting_entity_id: string;
  entity_legal_name: string;
  entity_tax_registration: string | null;
  source: 'ad_hoc' | 'opening' | 'recurring' | 'booking';
  status: InvoiceState;
  issue_date: string | null;
  due_date: string | null;
  subtotal_minor: bigint;
  tax_minor: bigint;
  round_off_minor: bigint;
  total_minor: bigint;
  amount_paid_minor: bigint;
  previous_balance_minor: bigint;
  bill_to_member_id: string | null;
  bill_to_sealed: Buffer | null;
  unit_label: string | null;
  pdf_key: string | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  cancelled_on: string | null;
  document_template_version: number | null;
  created_at: Date;
  version: number;
  /** I6 slice 4 (0095): the booking of a booking invoice. */
  booking_reference?: string | null;
}

/**
 * N1 / ADR-0008 addenda A1 and C (OQ-116, OQ-170): the staff document-number search of the invoice and receipt lists. The full
 * display number `PREFIX/YYYY/NNNNNN` matches exactly; `YYYY/NNNNNN` matches exactly the part after the series prefix (the text
 * after the first '/', served by the 0079 expression indexes). Never a partial or LIKE match. Without the prefix, documents of
 * more than one series of the property (two collecting entities, or the invoice and opening series) may share that part; the
 * list then answers all of them as an ordinary page in its own order.
 */
export const NUMBER_MATCH = (column: string, param: string): string =>
  `(${column} = ${param}::text OR (${param}::text ~ '^[0-9]{4}/[0-9]{6}$' AND substr(${column}, strpos(${column}, '/') + 1) = ${param}::text))`;

/** I5 slice 2: shared with the payment repositories, which lock a payer's open invoices. */
export const INVOICE_COLUMNS = `id, tenant_id, property_id, account_id, number_series_id, sequence_no, number, financial_year,
  collecting_entity_id, entity_legal_name, entity_tax_registration, source, status,
  issue_date::text AS issue_date, due_date::text AS due_date, subtotal_minor, tax_minor, round_off_minor, total_minor,
  amount_paid_minor, previous_balance_minor, bill_to_member_id, bill_to_sealed, unit_label, pdf_key, cancelled_at, cancel_reason, created_at, version,
  cancelled_on::text AS cancelled_on, document_template_version, booking_reference`;

export const toInvoice = (r: InvoiceDbRow): InvoiceRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  propertyId: r.property_id,
  accountId: r.account_id,
  numberSeriesId: r.number_series_id,
  sequenceNo: r.sequence_no,
  number: r.number,
  financialYear: r.financial_year,
  collectingEntityId: r.collecting_entity_id,
  entityLegalName: r.entity_legal_name,
  entityTaxRegistration: r.entity_tax_registration,
  source: r.source,
  status: r.status,
  issueDate: r.issue_date as LocalDate,
  dueDate: r.due_date as LocalDate,
  subtotalMinor: r.subtotal_minor,
  taxMinor: r.tax_minor,
  roundOffMinor: r.round_off_minor,
  totalMinor: r.total_minor,
  amountPaidMinor: r.amount_paid_minor,
  previousBalanceMinor: r.previous_balance_minor,
  billToMemberId: r.bill_to_member_id,
  billToSealed: r.bill_to_sealed ? r.bill_to_sealed.toString('base64') : null,
  unitLabel: r.unit_label,
  pdfKey: r.pdf_key,
  cancelledAt: r.cancelled_at,
  cancelReason: r.cancel_reason,
  cancelledOn: r.cancelled_on,
  createdAt: r.created_at,
  version: r.version,
  documentTemplateVersion: r.document_template_version,
  ...(r.booking_reference ? { bookingReference: r.booking_reference } : {}),
});

interface LineDbRow {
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
}

const toLine = (r: LineDbRow): InvoiceLineRow => ({
  id: r.id,
  invoiceId: r.invoice_id,
  position: r.position,
  kind: r.kind,
  description: r.description,
  hsnSac: r.hsn_sac,
  taxRateBp: BigInt(r.tax_rate_bp),
  amountMinor: r.amount_minor,
  taxMinor: r.tax_minor,
  cgstMinor: r.cgst_minor,
  sgstMinor: r.sgst_minor,
});

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** N2: the keyset of a page. A date sort carries (date, id) in its cursor; `id` carries the id alone. Invalid: first page. */
function keyOfCursor(cursor: string | undefined, column: string): { value: string | null; id: string | null } {
  const none = { value: null, id: null };
  if (!cursor) return none;
  if (column === 'id') return { value: null, id: idOfCursor(cursor) };
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || !DATE_KEY.test(parsed[0])) return none;
    const id = checkedCursor([parsed[1]], ['uuid'])?.[0] ?? null;
    return id ? { value: parsed[0], id } : none;
  } catch {
    return none;
  }
}

/** N2: the cursor of the last row shown, under the same sort. */
function encodeKey(row: InvoiceDbRow, column: string): string {
  if (column === 'id') return cursorOf(row.id);
  const date = column === 'issue_date' ? row.issue_date : row.due_date;
  return Buffer.from(JSON.stringify([date, row.id])).toString('base64url');
}

/** BIL-07 / BIL-09 / BIL-10: invoices and their lines. The database refuses changes to a posted invoice's substance. */
export class PgInvoiceRepository implements InvoiceRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  /** I4 slice 7 (PRP-07): the non-draft invoices of the units, with their unit id, in one statement (no N+1). */
  async ofUnits(
    unitIds: readonly string[],
    fallbackLimit: number,
  ): Promise<{ unitId: string; row: InvoiceRow; unitMore: boolean }[]> {
    // m5 (PRP-07): each unit's most recent invoices (UUID v7 ids order by creation, newest first), up to the property's stored
    // limit; `unit_more` marks a unit with more invoices than that limit.
    const { rows } = await this.client.query<InvoiceDbRow & { unit_ref: string; unit_more: boolean }>(
      `WITH units AS (
          SELECT id AS acct, unit_id AS unit_ref FROM receivables.billable_account
           WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL AND unit_id = ANY($3::uuid[])),
       limit_of AS (
          SELECT COALESCE((SELECT unit_invoice_list_limit FROM receivables.property_billing
                            WHERE tenant_id = $1 AND property_id = $2), $4::integer) AS lim),
       ranked AS (
          SELECT ${INVOICE_COLUMNS}, u.unit_ref,
                 row_number() OVER (PARTITION BY u.unit_ref ORDER BY invoice.id DESC) AS rn,
                 count(*) OVER (PARTITION BY u.unit_ref) AS total
            FROM receivables.invoice JOIN units u ON u.acct = account_id
           WHERE invoice.tenant_id = $1 AND invoice.property_id = $2 AND invoice.deleted_at IS NULL
             AND invoice.status <> 'draft')
       SELECT ${INVOICE_COLUMNS}, unit_ref, (total > (SELECT lim FROM limit_of)) AS unit_more
         FROM ranked WHERE rn <= (SELECT lim FROM limit_of) ORDER BY id DESC`,
      [this.tenantId, this.propertyId, [...unitIds], fallbackLimit],
    );
    return rows.map((r) => ({ unitId: r.unit_ref, row: toInvoice(r), unitMore: r.unit_more }));
  }

  /** I4 slice 7 (BR-ACC-02): the invoices of the consumer's accounts, read in one statement (no N+1). */
  async visibleTo(facts: VisibleAccountFacts, request: PageRequest): Promise<Page<InvoiceRow>> {
    const after = idOfCursor(request.cursor);
    const { rows } = await this.client.query<InvoiceDbRow>(
      `SELECT ${INVOICE_COLUMNS} FROM receivables.invoice
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL AND status <> 'draft'
          AND account_id IN (
            SELECT id FROM receivables.billable_account
             WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL
               AND (unit_id = ANY($4::uuid[]) OR ($5::uuid IS NOT NULL AND member_id = $5::uuid)))
          AND ($3::uuid IS NULL OR id > $3::uuid)
        ORDER BY id LIMIT $6`,
      [this.tenantId, this.propertyId, after, [...facts.unitIds], facts.memberId, request.limit + 1],
    );
    return pageOf(rows, request.limit, toInvoice);
  }

  /**
   * BIL-07 / BR-MNY-03 / ADR-0015 (M3): the invoice is written as a draft, its lines follow in one statement (the database
   * accepts a line only under a draft), and the same transaction promotes it to posted with its number. A cancelled or
   * posted invoice never takes a line again.
   */
  async insert(row: InvoiceRow, lines: readonly InvoiceLineRow[]): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.invoice (
         id, tenant_id, property_id, account_id, status, collecting_entity_id, entity_legal_name,
         entity_tax_registration, source, subtotal_minor, tax_minor, round_off_minor, total_minor, amount_paid_minor,
         previous_balance_minor, bill_to_member_id, bill_to_sealed, created_at, created_by, updated_by, version,
         fee_plan_id, period_start, period_end, run_id, unit_label, booking_reference)
       VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $18, $19,
         $20, $21, $22, $23, $24, $25)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.accountId,
        row.collectingEntityId,
        row.entityLegalName,
        row.entityTaxRegistration,
        row.source,
        m(row.subtotalMinor),
        m(row.taxMinor),
        m(row.roundOffMinor),
        m(row.totalMinor),
        m(row.amountPaidMinor),
        m(row.previousBalanceMinor),
        row.billToMemberId,
        row.billToSealed ? Buffer.from(row.billToSealed, 'base64') : null,
        row.createdAt,
        this.actorId,
        row.version,
        row.feePlanId ?? null,
        row.periodStart ?? null,
        row.periodEnd ?? null,
        row.runId ?? null,
        row.unitLabel ?? null,
        row.bookingReference ?? null,
      ],
    );
    if (lines.length > 0) {
      const values: unknown[] = [];
      const tuples = lines.map((line, i) => {
        values.push(
          line.id,
          this.tenantId,
          this.propertyId,
          row.id,
          line.position,
          line.kind,
          line.description,
          line.hsnSac,
          Number(line.taxRateBp),
          m(line.amountMinor),
          m(line.taxMinor),
          m(line.cgstMinor),
          m(line.sgstMinor),
          line.chargeHeadId ?? null,
          line.allocationPriority ?? null,
          line.ledgerCode ?? null,
          this.actorId,
        );
        const base = i * 17;
        const ph = Array.from({ length: 17 }, (_, k) => `$${base + k + 1}`);
        return `(${ph.join(', ')}, ${ph[16]})`;
      });
      await this.client.query(
        `INSERT INTO receivables.invoice_line (
           id, tenant_id, property_id, invoice_id, position, kind, description, hsn_sac, tax_rate_bp, amount_minor,
           tax_minor, cgst_minor, sgst_minor, charge_head_id, allocation_priority, ledger_code, created_by, updated_by)
         VALUES ${tuples.join(', ')}`,
        values,
      );
    }
    const { rowCount } = await this.client.query(
      `UPDATE receivables.invoice
          SET status = $4, number_series_id = $5, sequence_no = $6, number = $7, financial_year = $8,
              issue_date = $9, due_date = $10, updated_at = now(), updated_by = $11
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND status = 'draft'`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.status,
        row.numberSeriesId,
        row.sequenceNo,
        row.number,
        row.financialYear,
        row.issueDate,
        row.dueDate,
        this.actorId,
      ],
    );
    if (rowCount !== 1) throw new Error('the draft invoice could not be posted');
  }

  /** BIL-07: the key is set once; a row that already holds the key is left as it is (the trigger of 0038 allows only this). */
  async setPdfKey(invoiceId: string, key: string): Promise<void> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.invoice SET pdf_key = $4
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND deleted_at IS NULL AND (pdf_key IS NULL OR pdf_key = $4)`,
      [invoiceId, this.tenantId, this.propertyId, key],
    );
    if (rowCount !== 1) throw new Error('the invoice PDF key could not be set (missing, or a different key is stored)');
  }

  /** I5 slice 6 (RCT-04, OQ-100): the template version printed, set once (the trigger of 0073 refuses another value). */
  async setDocumentTemplateVersion(invoiceId: string, version: number): Promise<void> {
    await this.client.query(
      `UPDATE receivables.invoice SET document_template_version = $4
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND document_template_version IS NULL`,
      [invoiceId, this.tenantId, this.propertyId, version],
    );
  }

  /** I5 slice 6 fix (m3): the display numbers of the given invoices in one query (a draft has none). */
  async numbersOf(invoiceIds: readonly string[]): Promise<Map<string, string>> {
    if (invoiceIds.length === 0) return new Map();
    const { rows } = await this.client.query<{ id: string; number: string }>(
      `SELECT id, number FROM receivables.invoice
        WHERE tenant_id = $1 AND property_id = $2 AND id = ANY($3::uuid[]) AND number IS NOT NULL AND deleted_at IS NULL`,
      [this.tenantId, this.propertyId, [...invoiceIds]],
    );
    return new Map(rows.map((r) => [r.id, r.number]));
  }

  async get(id: string, opts: { forUpdate?: boolean } = {}): Promise<InvoiceRow | null> {
    const { rows } = await this.client.query<InvoiceDbRow>(
      `SELECT ${INVOICE_COLUMNS} FROM receivables.invoice
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND deleted_at IS NULL${opts.forUpdate ? ' FOR UPDATE' : ''}`,
      [id, this.tenantId, this.propertyId],
    );
    return rows[0] ? toInvoice(rows[0]) : null;
  }

  /** R25 m1: the invoices of the given ids in one statement, no row lock. */
  async getMany(ids: readonly string[]): Promise<InvoiceRow[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const { rows } = await this.client.query<InvoiceDbRow>(
      `SELECT ${INVOICE_COLUMNS} FROM receivables.invoice
        WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND property_id = $3 AND deleted_at IS NULL`,
      [unique, this.tenantId, this.propertyId],
    );
    return rows.map(toInvoice);
  }

  async recurringPeriodsOf(
    accountIds: readonly string[],
    periodStart: LocalDate,
    periodEnd: LocalDate,
  ): Promise<{ readonly accountId: string; readonly feePlanId: string }[]> {
    if (accountIds.length === 0) return [];
    // OQ-72: the overlap, not the equal start: the exclusion constraint refuses any overlapping live period of an account.
    const { rows } = await this.client.query<{ account_id: string; fee_plan_id: string }>(
      `SELECT account_id, fee_plan_id FROM receivables.invoice
        WHERE tenant_id = $1 AND property_id = $2 AND source = 'recurring' AND status <> 'cancelled'
          AND period_end >= $3 AND period_start <= $4 AND account_id = ANY($5::uuid[])`,
      [this.tenantId, this.propertyId, periodStart, periodEnd, [...accountIds]],
    );
    return rows.map((r) => ({ accountId: r.account_id, feePlanId: r.fee_plan_id }));
  }

  async linesOf(invoiceIds: readonly string[]): Promise<Map<string, InvoiceLineRow[]>> {
    const out = new Map<string, InvoiceLineRow[]>();
    if (invoiceIds.length === 0) return out;
    const { rows } = await this.client.query<LineDbRow>(
      `SELECT id, invoice_id, position, kind, description, hsn_sac, tax_rate_bp, amount_minor, tax_minor, cgst_minor, sgst_minor
         FROM receivables.invoice_line
        WHERE tenant_id = $1 AND property_id = $2 AND invoice_id = ANY($3::uuid[])
        ORDER BY invoice_id, position`,
      [this.tenantId, this.propertyId, [...invoiceIds]],
    );
    for (const r of rows) {
      const list = out.get(r.invoice_id) ?? [];
      list.push(toLine(r));
      out.set(r.invoice_id, list);
    }
    return out;
  }

  /**
   * API-08 / N2: one keyset page of the property's invoices. The order is (date, id) for a date sort and id for `id`; the
   * cursor carries the last row's key. An invalid cursor answers the first page. The column and direction come from the
   * whitelisted sort only; every caller value is a bound parameter.
   */
  async page(request: PageRequest, filter: InvoiceFilter): Promise<Page<InvoiceRow>> {
    const sort = filter.sort ?? 'id';
    const desc = sort.startsWith('-');
    const field = desc ? sort.slice(1) : sort;
    const column = field === 'issueDate' ? 'issue_date' : field === 'dueDate' ? 'due_date' : 'id';
    const key = keyOfCursor(request.cursor, column);
    const op = desc ? '<' : '>';
    const dir = desc ? 'DESC' : 'ASC';
    // The keyset compares the row with the cursor's own key: the id sort compares $5 (the id), a date sort (date, id).
    const lhs = column === 'id' ? 'id' : `(${column}, id)`;
    const rhs = column === 'id' ? '$5::uuid' : '($5::date, $6::uuid)';
    const { rows } = await this.client.query<InvoiceDbRow>(
      `SELECT ${INVOICE_COLUMNS} FROM receivables.invoice
        WHERE tenant_id = $1 AND property_id = $2 AND deleted_at IS NULL
          AND ($3::uuid IS NULL OR account_id = $3::uuid)
          AND ($4::text IS NULL OR status = $4::text)
          AND ($6::uuid IS NULL OR ${lhs} ${op} ${rhs})
          AND ($7::text IS NULL OR ${NUMBER_MATCH('number', '$7')})
          AND ($9::boolean IS NULL OR ((status IN ('posted', 'partially_paid') AND due_date < $10::date)) = $9::boolean)
          AND ($11::text IS NULL OR source = $11::text)
          AND ($12::date IS NULL OR issue_date >= $12::date)
          AND ($13::date IS NULL OR issue_date <= $13::date)
          AND ($14::date IS NULL OR due_date >= $14::date)
          AND ($15::date IS NULL OR due_date <= $15::date)
        ORDER BY ${column} ${dir}, id ${dir}
        LIMIT $8`,
      [
        this.tenantId,
        this.propertyId,
        filter.accountId ?? null,
        filter.status ?? null,
        column === 'id' ? key.id : key.value,
        key.id,
        filter.number ?? null,
        request.limit + 1,
        filter.isOverdue ?? null,
        filter.today ?? null,
        filter.source ?? null,
        filter.issuedFrom ?? null,
        filter.issuedTo ?? null,
        filter.dueFrom ?? null,
        filter.dueTo ?? null,
      ],
    );
    const shown = rows.slice(0, request.limit);
    const last = shown[shown.length - 1];
    return {
      items: shown.map(toInvoice),
      nextCursor: rows.length > request.limit && last ? encodeKey(last, column) : null,
    };
  }

  async update(row: InvoiceRow, expectedVersion: number): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.invoice
          SET status = $4, cancelled_at = $5, cancel_reason = $6, amount_paid_minor = $7, cancelled_on = $11,
              version = $8, updated_at = now(), updated_by = $9
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND version = $10`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.status,
        row.cancelledAt,
        row.cancelReason,
        m(row.amountPaidMinor),
        row.version,
        this.actorId,
        expectedVersion,
        row.cancelledOn ?? null,
      ],
    );
    return rowCount === 1;
  }

  async appliedCredit(invoiceId: string): Promise<bigint> {
    const { rows } = await this.client.query<{ n: bigint }>(
      `SELECT COALESCE(SUM(amount_minor), 0)::bigint AS n FROM receivables.credit_application
        WHERE tenant_id = $1 AND property_id = $2 AND invoice_id = $3`,
      [this.tenantId, this.propertyId, invoiceId],
    );
    return rows[0]?.n ?? 0n;
  }

  /** I6 slice 4 (AMN-04): the non-cancelled booking invoice of a booking (0095's unique index keeps at most one). */
  /**
   * I7 slice 6 (COM-03, OQ-337): the open invoices of the property due on any of the dates, in one unlocked statement on the
   * open-invoice due-date index (migrations 0134 and 0136). Opening invoices included. `number IS NOT NULL` names 0136's
   * predicate (every open invoice has its number, 0031 invoice_number_iff_posted); it is a presence test, never a lookup.
   */
  async openDueOn(dueDates: readonly LocalDate[]): Promise<InvoiceRow[]> {
    const unique = [...new Set(dueDates)];
    if (unique.length === 0) return [];
    const { rows } = await this.client.query<InvoiceDbRow>(
      `SELECT ${INVOICE_COLUMNS} FROM receivables.invoice
        WHERE tenant_id = $1 AND property_id = $2 AND due_date = ANY($3::date[])
          AND status IN ('posted', 'partially_paid') AND deleted_at IS NULL AND number IS NOT NULL
        ORDER BY due_date, id`,
      [this.tenantId, this.propertyId, unique],
    );
    return rows.map(toInvoice);
  }

  /**
   * I7 slice 7 fix (COM-04, owner ruling R48, OQ-327, BR-BIL-06): the property's billable accounts with an open (posted or
   * partially paid), numbered, live invoice due on or before `cutoff` (the open-invoice due-date index of 0136), each with its
   * party (unit or member), ascending by account after `after`; ids only, one statement, no row lock. The recipient of a unit
   * account is its current bill-to member, resolved by the caller through Residency.
   */
  async overdueAccounts(cutoff: LocalDate, after: string | null, limit: number): Promise<OverdueAccountRow[]> {
    const { rows } = await this.client.query<{ account_id: string; unit_id: string | null; member_id: string | null }>(
      `SELECT a.id::text AS account_id, a.unit_id::text, a.member_id::text FROM receivables.billable_account a
        WHERE a.tenant_id = $1 AND a.property_id = $2 AND ($4::uuid IS NULL OR a.id > $4::uuid)
          AND EXISTS (
            SELECT 1 FROM receivables.invoice i
             WHERE i.tenant_id = a.tenant_id AND i.property_id = a.property_id AND i.account_id = a.id
               AND i.due_date <= $3::date AND i.status IN ('posted', 'partially_paid') AND i.deleted_at IS NULL
               AND i.number IS NOT NULL)
        ORDER BY a.id
        LIMIT $5`,
      [this.tenantId, this.propertyId, cutoff, after, limit],
    );
    return rows.map((r) => ({ accountId: r.account_id, unitId: r.unit_id, memberId: r.member_id }));
  }

  async liveOfBooking(bookingId: string): Promise<InvoiceRow | null> {
    const { rows } = await this.client.query<InvoiceDbRow>(
      `SELECT ${INVOICE_COLUMNS} FROM receivables.invoice
        WHERE tenant_id = $1 AND property_id = $2 AND booking_reference = $3 AND status <> 'cancelled'`,
      [this.tenantId, this.propertyId, bookingId],
    );
    return rows[0] ? toInvoice(rows[0]) : null;
  }
}

/** ADR-0015 / OQ-71: the ledger, append-only; every row carries its property-local business date (BR-MNY-06). */
export class PgLedgerRepository implements LedgerRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly ids: IdGenerator,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async append(record: LedgerRecord): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.ledger_entry (
         id, tenant_id, property_id, account_id, seq, business_date, entry_type, balance_delta, advance_delta,
         balance_after, advance_after, ref_type, ref_id, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)`,
      [
        this.ids.next(),
        this.tenantId,
        this.propertyId,
        record.accountId,
        record.seq,
        record.businessDate,
        record.entryType,
        m(record.balanceDelta),
        m(record.advanceDelta),
        m(record.balanceAfter),
        m(record.advanceAfter),
        record.refType,
        record.refId,
        this.actorId,
      ],
    );
  }

  async list(accountId: string): Promise<LedgerRecord[]> {
    const { rows } = await this.client.query<{
      account_id: string;
      seq: bigint;
      business_date: string;
      entry_type: LedgerRecord['entryType'];
      ref_type: LedgerRecord['refType'];
      balance_delta: bigint;
      advance_delta: bigint;
      balance_after: bigint;
      advance_after: bigint;
      ref_id: string;
    }>(
      `SELECT account_id, seq, business_date::text AS business_date, entry_type, ref_type, balance_delta, advance_delta,
              balance_after, advance_after, ref_id
         FROM receivables.ledger_entry
        WHERE tenant_id = $1 AND property_id = $2 AND account_id = $3
        ORDER BY seq`,
      [this.tenantId, this.propertyId, accountId],
    );
    return rows.map(ledgerRecordOf);
  }

  /** I5 slice 6 fix (m3): the first ledger row of a payment on the account (the money it moved), one query. */
  async paymentEffectOf(accountId: string, paymentId: string): Promise<LedgerRecord | null> {
    const { rows } = await this.client.query<LedgerDbRow>(
      `SELECT account_id, seq, business_date::text AS business_date, entry_type, ref_type, balance_delta, advance_delta,
              balance_after, advance_after, ref_id
         FROM receivables.ledger_entry
        WHERE tenant_id = $1 AND property_id = $2 AND account_id = $3 AND ref_type = 'payment' AND ref_id = $4
        ORDER BY seq LIMIT 1`,
      [this.tenantId, this.propertyId, accountId, paymentId],
    );
    return rows[0] ? ledgerRecordOf(rows[0]) : null;
  }
}

interface LedgerDbRow {
  account_id: string;
  seq: bigint;
  business_date: string;
  entry_type: LedgerRecord['entryType'];
  ref_type: LedgerRecord['refType'];
  balance_delta: bigint;
  advance_delta: bigint;
  balance_after: bigint;
  advance_after: bigint;
  ref_id: string;
}

const ledgerRecordOf = (r: LedgerDbRow): LedgerRecord => ({
  accountId: r.account_id,
  seq: Number(r.seq),
  businessDate: r.business_date as LocalDate,
  entryType: r.entry_type,
  refType: r.ref_type,
  balanceDelta: r.balance_delta,
  advanceDelta: r.advance_delta,
  balanceAfter: r.balance_after,
  advanceAfter: r.advance_after,
  refId: r.ref_id,
});

/**
 * BR-MNY-05 / ADR-0007: the next number of a series, taken on the caller's connection. The series row is the last lock
 * of the posting (ADR-0015); a series that is missing or foreign is NOT_FOUND (404), never a 500.
 */
export class PgNumbering implements NumberingPort {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
  ) {}

  async allocate(seriesId: string, now: Date): Promise<{ sequence: number; prefix: string; financialYear: number }> {
    try {
      return await allocateSeriesNumber(this.client, {
        tenantId: this.tenantId,
        propertyId: this.propertyId,
        seriesId,
        now,
      });
    } catch (e) {
      if (e instanceof NumberSeriesNotFoundError) abort(domainError('NOT_FOUND', 'Not found'));
      throw e;
    }
  }
}

/**
 * OQ-78 / ADR-0014: the bill-to name is sealed under the data subject's key (the member's key in the audit schema, scope =
 * tenant), bound to the invoice id. A shredded key opens to null: the name is gone, the invoice row is not.
 */
export class SubjectBillToSeal implements BillToSeal {
  constructor(
    private readonly client: PoolClient,
    private readonly kek: Buffer,
    private readonly tenantId: string,
  ) {}

  async seal(memberId: string, name: string, labelId: string): Promise<string | null> {
    const dek = await getOrCreateDataKey(this.client, this.kek, this.tenantId, memberId);
    if (dek === null) return null;
    return encryptValue(dek, name, labelId, 0).toString('base64');
  }

  async open(memberId: string, sealed: string, labelId: string): Promise<string | null> {
    const dek = await readDataKey(this.client, this.kek, this.tenantId, memberId);
    if (!dek) return null;
    return decryptValue(dek, Buffer.from(sealed, 'base64'), labelId, 0) as string;
  }

  async openMany(items: readonly BillToOpenItem[]): Promise<Map<string, string | null>> {
    // m2: each member's key is read once for the whole batch; a shredded key opens every one of its names to null.
    const keys = new Map<string, Awaited<ReturnType<typeof readDataKey>>>();
    const out = new Map<string, string | null>();
    for (const item of items) {
      if (!keys.has(item.memberId))
        keys.set(item.memberId, await readDataKey(this.client, this.kek, this.tenantId, item.memberId));
      const dek = keys.get(item.memberId);
      out.set(
        item.labelId,
        dek ? (decryptValue(dek, Buffer.from(item.sealed, 'base64'), item.labelId, 0) as string) : null,
      );
    }
    return out;
  }
}

/**
 * BIL-12 / OQ-62 / ADR-0015: advance lots and their applications, on the caller's connection. A lot is protected by its
 * account's lock (taken by the caller before any read here); rows are append-only, so a reversal is a new row.
 */
export class PgCreditRepository implements CreditRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly ids: IdGenerator,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async lotsOf(accountId: string): Promise<CreditLotRow[]> {
    return (await this.lotsOfMany([accountId])).get(accountId) ?? [];
  }

  async lotsOfMany(
    accountIds: readonly string[],
    opts: { readonly reservedFor?: string } = {},
  ): Promise<Map<string, CreditLotRow[]>> {
    const grouped = new Map<string, CreditLotRow[]>();
    if (accountIds.length === 0) return grouped;
    // I6 slice 4 (OQ-212, BR-BIL-05): every live reservation (a reserve row no release row names) is subtracted from the lot's
    // usable remainder in this read; the part reserved for `reservedFor` is answered on its own.
    const { rows } = await this.client.query<{
      id: string;
      account_id: string;
      credit_on: string;
      original_minor: bigint;
      origin: CreditLotRow['origin'];
      remaining: bigint;
      reserved_own: bigint;
    }>(
      `WITH live AS (
         SELECT r.lot_id, r.booking_id, r.amount_minor
           FROM receivables.advance_reservation r
          WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.account_id = ANY($3::uuid[]) AND r.kind = 'reserve'
            AND NOT EXISTS (SELECT 1 FROM receivables.advance_reservation x WHERE x.releases_id = r.id))
       SELECT l.id, l.account_id, l.credit_on::text AS credit_on, l.original_minor, l.origin,
              (l.original_minor - COALESCE((SELECT SUM(a.amount_minor) FROM receivables.credit_application a
                                             WHERE a.lot_id = l.id AND a.tenant_id = l.tenant_id
                                               AND a.property_id = l.property_id), 0)
                                - COALESCE((SELECT SUM(v.amount_minor) FROM live v WHERE v.lot_id = l.id), 0))::bigint
                AS remaining,
              COALESCE((SELECT SUM(v.amount_minor) FROM live v
                         WHERE v.lot_id = l.id AND v.booking_id = $4::uuid), 0)::bigint AS reserved_own
         FROM receivables.advance_credit l
        WHERE l.tenant_id = $1 AND l.property_id = $2 AND l.account_id = ANY($3::uuid[]) AND l.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id)
        ORDER BY l.credit_on, l.id`,
      [this.tenantId, this.propertyId, [...accountIds], opts.reservedFor ?? null],
    );
    for (const r of rows) {
      const lot: CreditLotRow = {
        id: r.id,
        accountId: r.account_id,
        creditOn: r.credit_on as LocalDate,
        originalMinor: r.original_minor,
        remainingMinor: r.remaining,
        origin: r.origin,
        ...(opts.reservedFor ? { reservedMinor: BigInt(r.reserved_own) } : {}),
      };
      grouped.set(r.account_id, [...(grouped.get(r.account_id) ?? []), lot]);
    }
    return grouped;
  }

  /** I6 slice 4 (OQ-212, OQ-213): reservations, append-only, under the caller's account lock. */
  async insertReservations(rows: readonly CreditReservationRow[]): Promise<void> {
    for (const r of rows)
      await this.client.query(
        `INSERT INTO receivables.advance_reservation (
           id, tenant_id, property_id, account_id, lot_id, booking_id, payment_id, kind, amount_minor, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'reserve', $8, $9, $9)`,
        [
          r.id,
          this.tenantId,
          this.propertyId,
          r.accountId,
          r.lotId,
          r.bookingId,
          r.paymentId,
          m(r.amountMinor),
          this.actorId,
        ],
      );
  }

  async liveReservationsOf(bookingId: string): Promise<CreditReservationRow[]> {
    const { rows } = await this.client.query<{
      id: string;
      account_id: string;
      lot_id: string;
      booking_id: string;
      payment_id: string | null;
      amount_minor: bigint;
    }>(
      `SELECT r.id, r.account_id, r.lot_id, r.booking_id, r.payment_id, r.amount_minor
         FROM receivables.advance_reservation r
        WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.booking_id = $3 AND r.kind = 'reserve'
          AND NOT EXISTS (SELECT 1 FROM receivables.advance_reservation x WHERE x.releases_id = r.id)
        ORDER BY r.created_at, r.id`,
      [this.tenantId, this.propertyId, bookingId],
    );
    return rows.map((r) => ({
      id: r.id,
      accountId: r.account_id,
      lotId: r.lot_id,
      bookingId: r.booking_id,
      paymentId: r.payment_id,
      amountMinor: BigInt(r.amount_minor),
    }));
  }

  /** One release row per reservation, copying its lot, account, booking and amount; a second release is refused (unique). */
  async releaseReservations(reservationIds: readonly string[], reason: ReservationRelease): Promise<void> {
    for (const id of reservationIds)
      await this.client.query(
        `INSERT INTO receivables.advance_reservation (
           id, tenant_id, property_id, account_id, lot_id, booking_id, payment_id, kind, amount_minor, releases_id, release_reason,
           created_by, updated_by)
         SELECT $1, r.tenant_id, r.property_id, r.account_id, r.lot_id, r.booking_id, r.payment_id, 'release', r.amount_minor,
                r.id, $4, $5, $5
           FROM receivables.advance_reservation r
          WHERE r.id = $2 AND r.tenant_id = $3 AND r.kind = 'reserve'`,
        [this.ids.next(), id, this.tenantId, reason, this.actorId],
      );
  }

  /** I6 slice 5 fix F6 (OQ-274): the released reservations of a booking, each with the reason it was released for, oldest first. */
  async releasedReservationsOf(
    bookingId: string,
  ): Promise<(CreditReservationRow & { readonly reason: ReservationRelease })[]> {
    const { rows } = await this.client.query<{
      id: string;
      account_id: string;
      lot_id: string;
      booking_id: string;
      payment_id: string | null;
      amount_minor: bigint;
      reason: ReservationRelease;
    }>(
      `SELECT r.id, r.account_id, r.lot_id, r.booking_id, r.payment_id, r.amount_minor, x.release_reason AS reason
         FROM receivables.advance_reservation r
         JOIN receivables.advance_reservation x ON x.releases_id = r.id AND x.tenant_id = r.tenant_id
        WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.booking_id = $3 AND r.kind = 'reserve'
        ORDER BY r.created_at, r.id`,
      [this.tenantId, this.propertyId, bookingId],
    );
    return rows.map((r) => ({
      id: r.id,
      accountId: r.account_id,
      lotId: r.lot_id,
      bookingId: r.booking_id,
      paymentId: r.payment_id,
      amountMinor: BigInt(r.amount_minor),
      reason: r.reason,
    }));
  }

  /** Fix F13 (owner ruling R14): whether the booking ever had a reservation (a reserve row, released or not). */
  async anyReservationOf(bookingId: string): Promise<boolean> {
    const { rows } = await this.client.query<{ found: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM receivables.advance_reservation r
                       WHERE r.tenant_id = $1 AND r.property_id = $2 AND r.booking_id = $3 AND r.kind = 'reserve') AS found`,
      [this.tenantId, this.propertyId, bookingId],
    );
    return rows[0]?.found === true;
  }

  /** I6 slice 5 (OQ-210, migration 0102): the booking_refund lot of a booking invoice in this property, or null. */
  async bookingRefundLotOf(invoiceId: string): Promise<string | null> {
    const { rows } = await this.client.query<{ id: string }>(
      `SELECT id FROM receivables.advance_credit
        WHERE tenant_id = $1 AND property_id = $2 AND origin = 'booking_refund' AND ref_id = $3`,
      [this.tenantId, this.propertyId, invoiceId],
    );
    return rows[0]?.id ?? null;
  }

  /** I6 slice 8 (BKG-12, migration 0109): the deposit_release lot of a booking invoice in this property, or null. */
  async depositReleaseLotOf(invoiceId: string): Promise<string | null> {
    const { rows } = await this.client.query<{ id: string }>(
      `SELECT id FROM receivables.advance_credit
        WHERE tenant_id = $1 AND property_id = $2 AND origin = 'deposit_release' AND ref_id = $3`,
      [this.tenantId, this.propertyId, invoiceId],
    );
    return rows[0]?.id ?? null;
  }

  async getLot(id: string): Promise<(CreditLotRow & { readonly reversed: boolean }) | null> {
    const { rows } = await this.client.query<{
      id: string;
      account_id: string;
      credit_on: string;
      original_minor: bigint;
      origin: CreditLotRow['origin'];
      remaining: bigint;
      reversed: boolean;
    }>(
      `SELECT l.id, l.account_id, l.credit_on::text AS credit_on, l.original_minor, l.origin,
              (l.original_minor - COALESCE((SELECT SUM(a.amount_minor) FROM receivables.credit_application a
                                             WHERE a.lot_id = l.id AND a.tenant_id = l.tenant_id
                                               AND a.property_id = l.property_id), 0)
                                -- Fix F5 (architect m1): a live reservation is not usable, so a reserved lot is never whole.
                                - COALESCE((SELECT SUM(r.amount_minor) FROM receivables.advance_reservation r
                                             WHERE r.lot_id = l.id AND r.tenant_id = l.tenant_id AND r.kind = 'reserve'
                                               AND NOT EXISTS (SELECT 1 FROM receivables.advance_reservation x
                                                                WHERE x.releases_id = r.id)), 0))::bigint AS remaining,
              EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id) AS reversed
         FROM receivables.advance_credit l
        WHERE l.id = $1 AND l.tenant_id = $2 AND l.property_id = $3 AND l.deleted_at IS NULL`,
      [id, this.tenantId, this.propertyId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      accountId: r.account_id,
      creditOn: r.credit_on as LocalDate,
      originalMinor: r.original_minor,
      remainingMinor: r.remaining,
      origin: r.origin,
      reversed: r.reversed,
    };
  }

  async insertLotReversal(row: Parameters<CreditRepository['insertLotReversal']>[0]): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.advance_credit_reversal (
         id, tenant_id, property_id, account_id, lot_id, amount_minor, reason, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [row.id, this.tenantId, this.propertyId, row.accountId, row.lotId, m(row.amountMinor), row.reason, this.actorId],
    );
  }

  async insertLot(row: Parameters<CreditRepository['insertLot']>[0]): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.advance_credit (
         id, tenant_id, property_id, account_id, credit_on, original_minor, origin, ref_type, ref_id, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.accountId,
        row.creditOn,
        m(row.originalMinor),
        row.origin,
        row.refType,
        row.refId,
        this.actorId,
      ],
    );
  }

  async insertApplication(
    row: Parameters<CreditRepository['insertApplication']>[0],
    reason: string | null,
  ): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.credit_application (
         id, tenant_id, property_id, account_id, lot_id, invoice_id, reverses_id, amount_minor, reason, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.accountId,
        row.lotId,
        row.invoiceId,
        row.reversesId,
        m(row.amountMinor),
        reason,
        this.actorId,
      ],
    );
  }

  async getApplication(id: string): Promise<CreditApplicationRow | null> {
    const { rows } = await this.client.query<{
      id: string;
      account_id: string;
      lot_id: string;
      invoice_id: string;
      reverses_id: string | null;
      amount_minor: bigint;
      created_at: Date;
      reversed: boolean;
    }>(
      `SELECT a.id, a.account_id, a.lot_id, a.invoice_id, a.reverses_id, a.amount_minor, a.created_at,
              EXISTS (SELECT 1 FROM receivables.credit_application r WHERE r.reverses_id = a.id) AS reversed
         FROM receivables.credit_application a
        WHERE a.id = $1 AND a.tenant_id = $2 AND a.property_id = $3`,
      [id, this.tenantId, this.propertyId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      accountId: r.account_id,
      lotId: r.lot_id,
      invoiceId: r.invoice_id,
      reversesId: r.reverses_id,
      amountMinor: r.amount_minor,
      reversed: r.reversed,
      createdAt: r.created_at,
    };
  }

  async liveApplicationsOfLots(lotIds: readonly string[]): Promise<CreditApplicationRow[]> {
    // OQ-126: the positive applications of these lots that no reversal names, oldest first, in one query.
    if (lotIds.length === 0) return [];
    const { rows } = await this.client.query<{
      id: string;
      account_id: string;
      lot_id: string;
      invoice_id: string;
      amount_minor: bigint;
      created_at: Date;
    }>(
      `SELECT a.id, a.account_id, a.lot_id, a.invoice_id, a.amount_minor, a.created_at
         FROM receivables.credit_application a
        WHERE a.tenant_id = $1 AND a.property_id = $2 AND a.lot_id = ANY($3::uuid[]) AND a.reverses_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM receivables.credit_application r WHERE r.reverses_id = a.id)
        ORDER BY a.created_at, a.id`,
      [this.tenantId, this.propertyId, [...lotIds]],
    );
    return rows.map((r) => ({
      id: r.id,
      accountId: r.account_id,
      lotId: r.lot_id,
      invoiceId: r.invoice_id,
      reversesId: null,
      amountMinor: BigInt(r.amount_minor),
      reversed: false,
      createdAt: r.created_at,
    }));
  }
}

/**
 * BIL-11 / OQ-74: the opening import record, written once (a dry run or a commit), and the parties that already have an
 * active opening set. The results are row numbers, fields, codes and ids; no name is stored in clear.
 */
export class PgOpeningImportRepository implements OpeningImportRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly ids: IdGenerator,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async insert(row: OpeningImportRow, createdBy: string | null): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.opening_import (
         id, tenant_id, property_id, mode, file_hash, business_date, row_count, loaded_count, rejected_count,
         loaded_total_minor, results, created_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $13)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.mode,
        row.fileHash,
        row.businessDate,
        row.rowCount,
        row.loadedCount,
        row.rejectedCount,
        m(row.loadedTotalMinor),
        JSON.stringify(row.results),
        row.createdAt,
        createdBy ?? this.actorId,
      ],
    );
  }

  async get(id: string): Promise<OpeningImportRow | null> {
    const { rows } = await this.client.query<{
      id: string;
      mode: OpeningImportRow['mode'];
      file_hash: string;
      business_date: string;
      row_count: number;
      loaded_count: number;
      rejected_count: number;
      loaded_total_minor: bigint;
      results: unknown[];
      created_at: Date;
    }>(
      `SELECT id, mode, file_hash, business_date::text AS business_date, row_count, loaded_count, rejected_count,
              loaded_total_minor, results, created_at
         FROM receivables.opening_import
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3 AND deleted_at IS NULL`,
      [id, this.tenantId, this.propertyId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      mode: r.mode,
      fileHash: r.file_hash,
      businessDate: r.business_date as LocalDate,
      rowCount: r.row_count,
      loadedCount: r.loaded_count,
      rejectedCount: r.rejected_count,
      loadedTotalMinor: r.loaded_total_minor,
      results: r.results,
      createdAt: r.created_at,
    };
  }

  async activeSets(parties: readonly AccountParty[]): Promise<Set<string>> {
    const unitIds = parties.filter((p) => p.kind === 'unit').map((p) => p.id);
    const memberIds = parties.filter((p) => p.kind === 'member').map((p) => p.id);
    if (unitIds.length + memberIds.length === 0) return new Set();
    const { rows } = await this.client.query<{ key: string }>(
      `SELECT CASE WHEN a.unit_id IS NOT NULL THEN 'unit:' || a.unit_id::text ELSE 'member:' || a.member_id::text END AS key
         FROM receivables.billable_account a
        WHERE a.tenant_id = $1 AND a.property_id = $2
          AND (a.unit_id = ANY($3::uuid[]) OR a.member_id = ANY($4::uuid[]))
          AND (EXISTS (SELECT 1 FROM receivables.invoice i
                        WHERE i.account_id = a.id AND i.tenant_id = a.tenant_id AND i.property_id = a.property_id
                          AND i.source = 'opening' AND i.status <> 'cancelled')
               OR EXISTS (SELECT 1 FROM receivables.advance_credit l
                           WHERE l.account_id = a.id AND l.tenant_id = a.tenant_id AND l.property_id = a.property_id
                             AND l.origin = 'opening_advance'
                             AND NOT EXISTS (SELECT 1 FROM receivables.advance_credit_reversal v WHERE v.lot_id = l.id)))`,
      [this.tenantId, this.propertyId, unitIds, memberIds],
    );
    return new Set(rows.map((r) => r.key));
  }
}

/**
 * I6 slice 4 (AMN-04, OQ-229, OQ-240; migration 0095): the charge snapshots of paid bookings and their settlement outcome, on the
 * caller's connection. Written once per booking (a second write keeps the first); only the settlement columns change.
 */
export class PgBookingChargeRepository implements BookingChargeRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly ids: IdGenerator,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async insertIfAbsent(row: Omit<BookingChargeRow, 'settlement' | 'settlementReason' | 'invoiceId'>): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.booking_charge (
         id, tenant_id, property_id, booking_id, account_id, collecting_entity_id, charge_head_id, tax_rate_bp, hsn_sac,
         line_description, round_off_enabled, fee_minor, tax_minor, deposit_minor, round_off_minor, total_minor, created_by,
         updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $17)
       ON CONFLICT (tenant_id, property_id, booking_id) DO NOTHING`,
      [
        this.ids.next(),
        this.tenantId,
        this.propertyId,
        row.bookingId,
        row.accountId,
        row.collectingEntityId,
        row.chargeHeadId,
        row.taxRateBp,
        row.hsnSac,
        row.lineDescription,
        row.roundOffEnabled,
        m(row.feeMinor),
        m(row.taxMinor),
        m(row.depositMinor),
        m(row.roundOffMinor),
        m(row.totalMinor),
        this.actorId,
      ],
    );
  }

  /** Fix F3 (OQ-262): the booking's transaction-scoped advisory lock (tenant and booking in the key), held until the end. */
  async lockBooking(bookingId: string): Promise<void> {
    await this.client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('receivables.booking:' || $1 || ':' || $2, 0))`,
      [this.tenantId, bookingId],
    );
  }

  /** Fix F3 (OQ-262, 0098): the booking closed before confirmation; the first reason stands. */
  async close(bookingId: string, reason: 'expired' | 'cancelled' | 'rejected'): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.booking_closure (id, tenant_id, property_id, booking_id, reason, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (tenant_id, property_id, booking_id) DO NOTHING`,
      [this.ids.next(), this.tenantId, this.propertyId, bookingId, reason, this.actorId],
    );
  }

  async isClosed(bookingId: string): Promise<boolean> {
    const { rows } = await this.client.query<{ found: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM receivables.booking_closure
                       WHERE tenant_id = $1 AND property_id = $2 AND booking_id = $3) AS found`,
      [this.tenantId, this.propertyId, bookingId],
    );
    return rows[0]?.found === true;
  }

  async get(bookingId: string): Promise<BookingChargeRow | null> {
    const { rows } = await this.client.query<{
      booking_id: string;
      account_id: string;
      collecting_entity_id: string;
      charge_head_id: string | null;
      tax_rate_bp: number;
      hsn_sac: string | null;
      line_description: string | null;
      round_off_enabled: boolean;
      fee_minor: bigint;
      tax_minor: bigint;
      deposit_minor: bigint;
      round_off_minor: bigint;
      total_minor: bigint;
      settlement: BookingChargeRow['settlement'];
      settlement_reason: string | null;
      invoice_id: string | null;
    }>(
      `SELECT booking_id, account_id, collecting_entity_id, charge_head_id, tax_rate_bp, hsn_sac, line_description,
              round_off_enabled, fee_minor, tax_minor, deposit_minor, round_off_minor, total_minor, settlement,
              settlement_reason, invoice_id
         FROM receivables.booking_charge WHERE tenant_id = $1 AND property_id = $2 AND booking_id = $3`,
      [this.tenantId, this.propertyId, bookingId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      bookingId: r.booking_id,
      accountId: r.account_id,
      collectingEntityId: r.collecting_entity_id,
      chargeHeadId: r.charge_head_id,
      taxRateBp: r.tax_rate_bp,
      hsnSac: r.hsn_sac,
      lineDescription: r.line_description,
      roundOffEnabled: r.round_off_enabled,
      feeMinor: BigInt(r.fee_minor),
      taxMinor: BigInt(r.tax_minor),
      depositMinor: BigInt(r.deposit_minor),
      roundOffMinor: BigInt(r.round_off_minor),
      totalMinor: BigInt(r.total_minor),
      settlement: r.settlement,
      settlementReason: r.settlement_reason,
      invoiceId: r.invoice_id,
    };
  }

  async settle(
    bookingId: string,
    to: {
      readonly settlement: BookingChargeRow['settlement'];
      readonly reason: string | null;
      readonly invoiceId: string | null;
    },
  ): Promise<void> {
    await this.client.query(
      `UPDATE receivables.booking_charge
          SET settlement = $4, settlement_reason = $5, invoice_id = $6, updated_at = now(), updated_by = $7, version = version + 1
        WHERE tenant_id = $1 AND property_id = $2 AND booking_id = $3`,
      [this.tenantId, this.propertyId, bookingId, to.settlement, to.reason, to.invoiceId, this.actorId],
    );
  }
}
