import type {
  DocumentTemplateRepository,
  DocumentTemplateRow,
  ReceiptDeliveryOutcome,
  ReceiptDocumentRepository,
  ReceiptDocumentRow,
  StoredReceiptFacts,
  TemplateImageRow,
} from '@propsquare/application-receivables';
import type { PoolClient } from '@propsquare/platform';
import type { IdGenerator } from '@propsquare/shared-kernel';

/**
 * I5 slice 6 (RCT-01, RCT-03 to RCT-05, OQ-100; migrations 0072 and 0073): the template versions and their image uploads, and
 * each receipt's document row. Every statement names the tenant and property of the transaction beside RLS (ADR-0004).
 */
export class PgDocumentTemplateRepository implements DocumentTemplateRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly ids: IdGenerator,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async versions(): Promise<{ version: number; createdAt: Date }[]> {
    const { rows } = await this.client.query<{ v: number; created_at: Date }>(
      `SELECT template_version AS v, created_at FROM receivables.document_template
        WHERE tenant_id = $1 AND property_id = $2 ORDER BY template_version`,
      [this.tenantId, this.propertyId],
    );
    return rows.map((r) => ({ version: r.v, createdAt: r.created_at }));
  }

  private static row(r: TemplateDbRow): DocumentTemplateRow {
    return {
      version: r.template_version,
      footerText: r.footer_text,
      logoImageId: r.logo_image_id,
      signatureImageId: r.signature_image_id,
      logoFingerprint:
        r.logo_sha256 && r.logo_size_bytes ? { sha256: r.logo_sha256, sizeBytes: r.logo_size_bytes } : null,
      signatureFingerprint:
        r.signature_sha256 && r.signature_size_bytes
          ? { sha256: r.signature_sha256, sizeBytes: r.signature_size_bytes }
          : null,
      createdAt: r.created_at,
    };
  }

  async get(version: number): Promise<DocumentTemplateRow | null> {
    const { rows } = await this.client.query<TemplateDbRow>(
      `SELECT ${TEMPLATE_COLUMNS} FROM receivables.document_template
        WHERE tenant_id = $1 AND property_id = $2 AND template_version = $3`,
      [this.tenantId, this.propertyId, version],
    );
    return rows[0] ? PgDocumentTemplateRepository.row(rows[0]) : null;
  }

  async latest(): Promise<DocumentTemplateRow | null> {
    const { rows } = await this.client.query<TemplateDbRow>(
      `SELECT ${TEMPLATE_COLUMNS} FROM receivables.document_template
        WHERE tenant_id = $1 AND property_id = $2 ORDER BY template_version DESC LIMIT 1`,
      [this.tenantId, this.propertyId],
    );
    return rows[0] ? PgDocumentTemplateRepository.row(rows[0]) : null;
  }

  /**
   * The next version is written only when the highest stored version is `expectedVersion`; a concurrent writer of the same
   * version meets the unique constraint, which answers false here (a version conflict), never an error.
   */
  async insert(row: DocumentTemplateRow, expectedVersion: number): Promise<boolean> {
    const { rows } = await this.client.query<{ inserted: boolean }>(
      `WITH latest AS (
         SELECT COALESCE(max(template_version), 0) AS v FROM receivables.document_template
          WHERE tenant_id = $2 AND property_id = $3)
       INSERT INTO receivables.document_template (id, tenant_id, property_id, template_version, footer_text, logo_image_id,
         signature_image_id, created_at, updated_at, created_by, updated_by, logo_sha256, logo_size_bytes, signature_sha256,
         signature_size_bytes)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $9, $11, $12, $13, $14 FROM latest WHERE latest.v = $10
       ON CONFLICT ON CONSTRAINT document_template_version_once DO NOTHING
       RETURNING true AS inserted`,
      [
        this.ids.next(),
        this.tenantId,
        this.propertyId,
        row.version,
        row.footerText,
        row.logoImageId,
        row.signatureImageId,
        row.createdAt,
        this.actorId,
        expectedVersion,
        // m2 (migration 0075): the bytes of each named image as they are now.
        row.logoFingerprint?.sha256 ?? null,
        row.logoFingerprint?.sizeBytes ?? null,
        row.signatureFingerprint?.sha256 ?? null,
        row.signatureFingerprint?.sizeBytes ?? null,
      ],
    );
    return rows.length === 1;
  }

  async insertImage(row: TemplateImageRow): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.document_template_image (id, tenant_id, property_id, purpose, object_key, content_type, expires_at,
         created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [row.id, this.tenantId, this.propertyId, row.purpose, row.key, row.contentType, row.expiresAt, this.actorId],
    );
  }

  async image(id: string): Promise<TemplateImageRow | null> {
    const { rows } = await this.client.query<{
      id: string;
      purpose: TemplateImageRow['purpose'];
      object_key: string;
      content_type: TemplateImageRow['contentType'];
      expires_at: Date;
    }>(
      `SELECT id, purpose, object_key, content_type, expires_at FROM receivables.document_template_image
        WHERE id = $1 AND tenant_id = $2 AND property_id = $3`,
      [id, this.tenantId, this.propertyId],
    );
    const r = rows[0];
    return r
      ? { id: r.id, key: r.object_key, purpose: r.purpose, contentType: r.content_type, expiresAt: r.expires_at }
      : null;
  }
}

interface TemplateDbRow {
  template_version: number;
  footer_text: string | null;
  logo_image_id: string | null;
  signature_image_id: string | null;
  logo_sha256: string | null;
  logo_size_bytes: number | null;
  signature_sha256: string | null;
  signature_size_bytes: number | null;
  created_at: Date;
}
const TEMPLATE_COLUMNS =
  'template_version, footer_text, logo_image_id, signature_image_id, logo_sha256, logo_size_bytes, signature_sha256, signature_size_bytes, created_at';

interface ReceiptDocumentDbRow {
  receipt_id: string;
  facts: StoredReceiptFacts;
  template_version: number | null;
  pdf_key: string | null;
  rendered_receipt_version: number | null;
  rendered_at: Date | null;
  delivered_receipt_version: number | null;
  delivery_outcome: ReceiptDeliveryOutcome | null;
}

export class PgReceiptDocumentRepository implements ReceiptDocumentRepository {
  constructor(
    private readonly client: PoolClient,
    private readonly tenantId: string,
    private readonly propertyId: string,
    private readonly actorId: string | null,
  ) {}

  async get(receiptId: string): Promise<ReceiptDocumentRow | null> {
    const { rows } = await this.client.query<ReceiptDocumentDbRow>(
      `SELECT receipt_id, facts, template_version, pdf_key, rendered_receipt_version, rendered_at, delivered_receipt_version,
              delivery_outcome
         FROM receivables.receipt_document WHERE receipt_id = $1 AND tenant_id = $2 AND property_id = $3`,
      [receiptId, this.tenantId, this.propertyId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      receiptId: r.receipt_id,
      facts: r.facts,
      templateVersion: r.template_version,
      pdfKey: r.pdf_key,
      renderedReceiptVersion: r.rendered_receipt_version,
      renderedAt: r.rendered_at,
      deliveredReceiptVersion: r.delivered_receipt_version,
      deliveryOutcome: r.delivery_outcome,
    };
  }

  async insert(row: ReceiptDocumentRow): Promise<void> {
    await this.client.query(
      `INSERT INTO receivables.receipt_document (id, tenant_id, property_id, receipt_id, facts, template_version, created_by, updated_by)
       VALUES ($1, $2, $3, $1, $4::jsonb, $5, $6, $6)
       ON CONFLICT ON CONSTRAINT receipt_document_once DO NOTHING`,
      [row.receiptId, this.tenantId, this.propertyId, JSON.stringify(row.facts), row.templateVersion, this.actorId],
    );
  }

  async markRendered(
    receiptId: string,
    render: { readonly pdfKey: string; readonly receiptVersion: number; readonly renderedAt: Date },
  ): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.receipt_document
          SET pdf_key = $4, rendered_receipt_version = $5, rendered_at = $6, updated_at = now(), updated_by = $7,
              version = version + 1
        WHERE receipt_id = $1 AND tenant_id = $2 AND property_id = $3
          AND (rendered_receipt_version IS NULL OR rendered_receipt_version < $5)`,
      [
        receiptId,
        this.tenantId,
        this.propertyId,
        render.pdfKey,
        render.receiptVersion,
        render.renderedAt,
        this.actorId,
      ],
    );
    return rowCount === 1;
  }

  async markDelivered(receiptId: string, receiptVersion: number, outcome: ReceiptDeliveryOutcome): Promise<boolean> {
    const { rowCount } = await this.client.query(
      `UPDATE receivables.receipt_document
          SET delivered_receipt_version = $4, delivery_outcome = $5, updated_at = now(), updated_by = $6, version = version + 1
        WHERE receipt_id = $1 AND tenant_id = $2 AND property_id = $3
          AND (delivered_receipt_version IS NULL OR delivered_receipt_version < $4)`,
      [receiptId, this.tenantId, this.propertyId, receiptVersion, outcome, this.actorId],
    );
    return rowCount === 1;
  }
}
