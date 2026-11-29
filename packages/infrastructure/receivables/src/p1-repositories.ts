import type { Page, PageRequest } from '@propsquare/application-kernel';
import type {
  ReceiptDeliveryOutcome,
  ReceiptReprintRepository,
  ReceiptReprintRow,
  SettlementImportRow,
  SettlementLineRow,
  SettlementRepository,
} from '@propsquare/application-receivables';
import { SETTLEMENT_OUTCOMES, type SettlementOutcome, type SettlementPayment } from '@propsquare/domain-receivables';
import type { PoolClient } from '@propsquare/platform';
import type { LocalDate } from '@propsquare/shared-kernel';
import { idOfCursor, pageOf } from './invoice-repositories';

/**
 * I5 slice 9 adapters (PAY-11 migration 0081, RCT-07 migration 0082). Each statement runs on the transaction's own connection
 * and names the tenant and the property beside RLS (ADR-0004). Money is bigint paise (BR-MNY-01), written as digit strings and
 * read as BigInt by the pool. Imports and copies are keyset pages by id, newest first (UUID v7 ids order by creation); the lines
 * of an import page by their position.
 */

const m = (v: bigint | null): string | null => (v === null ? null : v.toString());

// ---------- PAY-11 ----------

interface ImportDbRow {
  id: string;
  tenant_id: string;
  property_id: string;
  collecting_entity_id: string;
  upload_key: string;
  file_sha256: string;
  period_from: string;
  period_to: string;
  settlement_lag_days: number;
  line_count: number;
  counts: Record<string, number>;
  flagged: number;
  imported_by: string;
  created_at: Date;
}

const IMPORT_COLUMNS = `id, tenant_id, property_id, collecting_entity_id, upload_key, file_sha256,
  to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to, settlement_lag_days,
  line_count, counts, flagged, imported_by, created_at`;

const toImport = (r: ImportDbRow): SettlementImportRow => ({
  id: r.id,
  tenantId: r.tenant_id,
  propertyId: r.property_id,
  collectingEntityId: r.collecting_entity_id,
  uploadKey: r.upload_key,
  fileSha256: r.file_sha256,
  periodFrom: r.period_from as LocalDate,
  periodTo: r.period_to as LocalDate,
  settlementLagDays: r.settlement_lag_days,
  lineCount: r.line_count,
  counts: Object.fromEntries(SETTLEMENT_OUTCOMES.map((o) => [o, Number(r.counts[o] ?? 0)])) as Record<
    SettlementOutcome,
    number
  >,
  flagged: r.flagged,
  importedBy: r.imported_by,
  createdAt: r.created_at,
});

interface LineDbRow {
  id: string;
  import_id: string;
  position: number;
  line_no: number | null;
  entry_type: string | null;
  gateway_payment_id: string | null;
  payment_id: string | null;
  outcome: SettlementOutcome;
  reported_minor: bigint | null;
  expected_minor: bigint | null;
  fee_minor: bigint | null;
  tax_minor: bigint | null;
}

const toLine = (r: LineDbRow): SettlementLineRow => ({
  id: r.id,
  importId: r.import_id,
  position: r.position,
  lineNo: r.line_no,
  entryType: r.entry_type,
  gatewayPaymentId: r.gateway_payment_id,
  paymentId: r.payment_id,
  outcome: r.outcome,
  reportedMinor: r.reported_minor,
  expectedMinor: r.expected_minor,
  feeMinor: r.fee_minor,
  taxMinor: r.tax_minor,
});

const positionCursor = (position: number) => Buffer.from(`p:${position}`).toString('base64url');
function positionOf(cursor: string | undefined): number {
  if (!cursor) return 0;
  const text = Buffer.from(cursor, 'base64url').toString('utf8');
  const match = /^p:(\d{1,6})$/.exec(text);
  return match ? Number(match[1]) : 0;
}

interface CapturedDbRow {
  id: string;
  gateway_payment_id: string;
  expected_minor: bigint;
  captured_on: string;
}
const toSettlementPayment = (r: CapturedDbRow): SettlementPayment => ({
  paymentId: r.id,
  gatewayPaymentId: r.gateway_payment_id,
  expectedMinor: r.expected_minor,
  capturedOn: r.captured_on as LocalDate,
});

/**
 * Our captured online payments of a collecting entity's credentials (the entity's merchant account, PAY-08), with the
 * property-local day of the capture ($4 is the property's time zone; R6).
 */
const CAPTURED = `SELECT p.id, p.gateway_payment_id, (p.amount_minor + p.convenience_fee_minor) AS expected_minor,
        to_char(p.posted_at AT TIME ZONE $4, 'YYYY-MM-DD') AS captured_on
   FROM receivables.payment p
   JOIN receivables.gateway_credential c
     ON c.id = p.gateway_credential_id AND c.tenant_id = p.tenant_id AND c.property_id = p.property_id
  WHERE p.tenant_id = $1 AND p.property_id = $2 AND p.deleted_at IS NULL AND p.channel = 'online'
    AND p.state IN ('success', 'reversed') AND p.gateway_payment_id IS NOT NULL AND c.collecting_entity_id = $3`;

export class PgSettlementRepository implements SettlementRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async byFile(fileSha256: string): Promise<SettlementImportRow | null> {
    const { rows } = await this.client.query<ImportDbRow>(
      `SELECT ${IMPORT_COLUMNS} FROM receivables.settlement_import
        WHERE tenant_id = $1 AND property_id = $2 AND file_sha256 = $3`,
      [this.tenantId, this.propertyId, fileSha256],
    );
    return rows[0] ? toImport(rows[0]) : null;
  }

  async byUploadKey(uploadKey: string): Promise<SettlementImportRow | null> {
    const { rows } = await this.client.query<ImportDbRow>(
      `SELECT ${IMPORT_COLUMNS} FROM receivables.settlement_import
        WHERE tenant_id = $1 AND property_id = $2 AND upload_key = $3`,
      [this.tenantId, this.propertyId, uploadKey],
    );
    return rows[0] ? toImport(rows[0]) : null;
  }

  async insert(row: SettlementImportRow, lines: readonly SettlementLineRow[]): Promise<boolean> {
    // Either unique constraint (the file content of 0081, the upload key of 0085, C3) makes a concurrent second import a no-op.
    const { rowCount } = await this.client.query(
      `INSERT INTO receivables.settlement_import (id, tenant_id, property_id, collecting_entity_id, upload_key, file_sha256,
         period_from, period_to, line_count, counts, flagged, imported_by, created_at, created_by, updated_by,
         settlement_lag_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14, $15)
       ON CONFLICT DO NOTHING`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.collectingEntityId,
        row.uploadKey,
        row.fileSha256,
        row.periodFrom,
        row.periodTo,
        row.lineCount,
        JSON.stringify(row.counts),
        row.flagged,
        row.importedBy,
        row.createdAt,
        this.actorId,
        row.settlementLagDays,
      ],
    );
    if (rowCount !== 1) return false;
    // One statement for every line (a report has at most 10,000), the arrays aligned by position.
    if (lines.length > 0)
      await this.client.query(
        `INSERT INTO receivables.settlement_line (id, tenant_id, property_id, import_id, position, line_no, entry_type,
           gateway_payment_id, payment_id, outcome, reported_minor, expected_minor, fee_minor, tax_minor, created_by, updated_by)
         SELECT l.id, $1, $2, $3, l.position, l.line_no, l.entry_type, l.gateway_payment_id, l.payment_id, l.outcome,
                l.reported_minor, l.expected_minor, l.fee_minor, l.tax_minor, $4, $4
           FROM unnest($5::uuid[], $6::int[], $7::int[], $8::text[], $9::text[], $10::uuid[], $11::text[], $12::bigint[],
                       $13::bigint[], $14::bigint[], $15::bigint[])
             AS l(id, position, line_no, entry_type, gateway_payment_id, payment_id, outcome, reported_minor, expected_minor,
                  fee_minor, tax_minor)`,
        [
          this.tenantId,
          this.propertyId,
          row.id,
          this.actorId,
          lines.map((l) => l.id),
          lines.map((l) => l.position),
          lines.map((l) => l.lineNo),
          lines.map((l) => l.entryType),
          lines.map((l) => l.gatewayPaymentId),
          lines.map((l) => l.paymentId),
          lines.map((l) => l.outcome),
          lines.map((l) => m(l.reportedMinor)),
          lines.map((l) => m(l.expectedMinor)),
          lines.map((l) => m(l.feeMinor)),
          lines.map((l) => m(l.taxMinor)),
        ],
      );
    return true;
  }

  async get(id: string): Promise<SettlementImportRow | null> {
    const { rows } = await this.client.query<ImportDbRow>(
      `SELECT ${IMPORT_COLUMNS} FROM receivables.settlement_import WHERE tenant_id = $1 AND property_id = $2 AND id = $3`,
      [this.tenantId, this.propertyId, id],
    );
    return rows[0] ? toImport(rows[0]) : null;
  }

  async page(request: PageRequest): Promise<Page<SettlementImportRow>> {
    const { rows } = await this.client.query<ImportDbRow>(
      `SELECT ${IMPORT_COLUMNS} FROM receivables.settlement_import
        WHERE tenant_id = $1 AND property_id = $2 AND ($3::uuid IS NULL OR id < $3::uuid)
        ORDER BY id DESC LIMIT $4`,
      [this.tenantId, this.propertyId, idOfCursor(request.cursor), request.limit + 1],
    );
    return pageOf(rows, request.limit, toImport);
  }

  async linesPage(
    importId: string,
    request: PageRequest,
    outcome: SettlementOutcome | null,
  ): Promise<Page<SettlementLineRow>> {
    const { rows } = await this.client.query<LineDbRow>(
      `SELECT id, import_id, position, line_no, entry_type, gateway_payment_id, payment_id, outcome, reported_minor,
              expected_minor, fee_minor, tax_minor
         FROM receivables.settlement_line
        WHERE tenant_id = $1 AND property_id = $2 AND import_id = $3 AND position > $4
          AND ($5::text IS NULL OR outcome = $5::text)
        ORDER BY position LIMIT $6`,
      [this.tenantId, this.propertyId, importId, positionOf(request.cursor), outcome, request.limit + 1],
    );
    const shown = rows.slice(0, request.limit);
    const last = shown[shown.length - 1];
    return {
      items: shown.map(toLine),
      nextCursor: rows.length > request.limit && last ? positionCursor(last.position) : null,
    };
  }

  async capturedOnline(input: {
    readonly collectingEntityId: string;
    readonly from: LocalDate;
    readonly to: LocalDate;
    readonly timeZone: string;
  }): Promise<SettlementPayment[]> {
    // The capture's property-local day (posted_at in the property zone), never the database day.
    const { rows } = await this.client.query<CapturedDbRow>(
      `${CAPTURED}
          AND p.posted_at >= ($5::date)::timestamp AT TIME ZONE $4
          AND p.posted_at < ($6::date + 1)::timestamp AT TIME ZONE $4
        ORDER BY p.posted_at, p.id`,
      [this.tenantId, this.propertyId, input.collectingEntityId, input.timeZone, input.from, input.to],
    );
    return rows.map(toSettlementPayment);
  }

  async byGatewayIds(
    collectingEntityId: string,
    gatewayPaymentIds: readonly string[],
    timeZone: string,
  ): Promise<SettlementPayment[]> {
    const { rows } = await this.client.query<CapturedDbRow>(
      `${CAPTURED} AND p.gateway_payment_id = ANY($5::text[]) ORDER BY p.id`,
      [this.tenantId, this.propertyId, collectingEntityId, timeZone, [...gatewayPaymentIds]],
    );
    return rows.map(toSettlementPayment);
  }
}

// ---------- RCT-07 ----------

interface ReprintDbRow {
  id: string;
  receipt_id: string;
  kind: 'print' | 'resend';
  requested_by: string;
  receipt_version: number;
  rendered_receipt_version: number | null;
  pdf_key: string | null;
  rendered_at: Date | null;
  delivery_outcome: ReceiptDeliveryOutcome | null;
  created_at: Date;
}
const REPRINT_COLUMNS = `id, receipt_id, kind, requested_by, receipt_version, rendered_receipt_version, pdf_key, rendered_at,
  delivery_outcome, created_at`;
const toReprint = (r: ReprintDbRow): ReceiptReprintRow => ({
  id: r.id,
  receiptId: r.receipt_id,
  kind: r.kind,
  requestedBy: r.requested_by,
  receiptVersion: r.receipt_version,
  renderedReceiptVersion: r.rendered_receipt_version,
  pdfKey: r.pdf_key,
  renderedAt: r.rendered_at,
  deliveryOutcome: r.delivery_outcome,
  createdAt: r.created_at,
});

export class PgReceiptReprintRepository implements ReceiptReprintRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async insert(row: ReceiptReprintRow): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.receipt_reprint (id, tenant_id, property_id, receipt_id, kind, requested_by, receipt_version,
         created_at, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
      [
        row.id,
        this.tenantId,
        this.propertyId,
        row.receiptId,
        row.kind,
        row.requestedBy,
        row.receiptVersion,
        row.createdAt,
        this.actorId,
      ],
    );
  }

  async get(id: string): Promise<ReceiptReprintRow | null> {
    const { rows } = await this.client.query<ReprintDbRow>(
      `SELECT ${REPRINT_COLUMNS} FROM receivables.receipt_reprint WHERE tenant_id = $1 AND property_id = $2 AND id = $3`,
      [this.tenantId, this.propertyId, id],
    );
    return rows[0] ? toReprint(rows[0]) : null;
  }

  async ofReceipt(receiptId: string, limit: number): Promise<ReceiptReprintRow[]> {
    const { rows } = await this.client.query<ReprintDbRow>(
      `SELECT ${REPRINT_COLUMNS} FROM receivables.receipt_reprint
        WHERE tenant_id = $1 AND property_id = $2 AND receipt_id = $3 ORDER BY id DESC LIMIT $4`,
      [this.tenantId, this.propertyId, receiptId, limit],
    );
    return rows.map(toReprint);
  }

  async markRendered(id: string, pdfKey: string, renderedAt: Date, renderedReceiptVersion: number): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.receipt_reprint
          SET pdf_key = $4, rendered_at = $5, rendered_receipt_version = $7, updated_at = now(), updated_by = $6,
              version = version + 1
        WHERE tenant_id = $1 AND property_id = $2 AND id = $3 AND pdf_key IS NULL`,
      [this.tenantId, this.propertyId, id, pdfKey, renderedAt, this.actorId, renderedReceiptVersion],
    );
    return rowCount === 1;
  }

  async markDelivered(id: string, outcome: ReceiptDeliveryOutcome): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.receipt_reprint
          SET delivery_outcome = $4, updated_at = now(), updated_by = $5, version = version + 1
        WHERE tenant_id = $1 AND property_id = $2 AND id = $3 AND delivery_outcome IS NULL AND kind = 'resend'`,
      [this.tenantId, this.propertyId, id, outcome, this.actorId],
    );
    return rowCount === 1;
  }
}
