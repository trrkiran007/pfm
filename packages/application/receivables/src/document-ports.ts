import type { TemplateImagePurpose, TemplateImageType } from '@propsquare/domain-receivables';

/**
 * I5 slice 6 (RCT-01, RCT-03 to RCT-05, OQ-100): the ports of the receipt documents and the document template, in a module of
 * their own so that ports.ts and the use cases import them without a cycle. Bound in infrastructure; proved over PostgreSQL.
 */

/** m2 (I5 slice 6 fix): the SHA-256 (hex) and size of an object's bytes. */
export interface ImageFingerprint {
  readonly sha256: string;
  readonly sizeBytes: number;
}

/** RCT-04 / OQ-100: one version of the property's template (append-only; the highest version is in force). */
export interface DocumentTemplateRow {
  readonly version: number;
  readonly footerText: string | null;
  readonly logoImageId: string | null;
  readonly signatureImageId: string | null;
  /** m2 (I5 slice 6 fix): the bytes of each named image as they were when this version was written (frozen once named). */
  readonly logoFingerprint?: ImageFingerprint | null;
  readonly signatureFingerprint?: ImageFingerprint | null;
  readonly createdAt: Date;
}

/** RCT-04 / API-07: an image key the upload route issued for one purpose. */
export interface TemplateImageRow {
  readonly id: string;
  readonly key: string;
  readonly purpose: TemplateImagePurpose;
  readonly contentType: TemplateImageType;
  readonly expiresAt: Date;
}

export interface DocumentTemplateRepository {
  versions(): Promise<{ readonly version: number; readonly createdAt: Date }[]>;
  get(version: number): Promise<DocumentTemplateRow | null>;
  latest(): Promise<DocumentTemplateRow | null>;
  /** Inserts `row` as the next version when the highest stored version is `expectedVersion` (0 for none); false when stale. */
  insert(row: DocumentTemplateRow, expectedVersion: number): Promise<boolean>;
  insertImage(row: TemplateImageRow): Promise<void>;
  image(id: string): Promise<TemplateImageRow | null>;
}

/**
 * RCT-03 / OQ-161: the facts of a receipt gathered once, at its first render, and stored with its document row. The payer's and
 * the collector's names are printed as they were at issue: each is sealed under its ADR-0014 subject key (the member's, the
 * user's) bound to the receipt id, exactly as an invoice seals its bill-to name (OQ-78), and opened at every render; after
 * erasure the key is gone and the copy prints a dash.
 */
export interface StoredReceiptFacts {
  readonly propertyName: string;
  readonly propertyAddress: readonly string[];
  readonly issuerName: string;
  readonly taxRegistration: string | null;
  readonly unitLabel: string | null;
  readonly payerMemberId: string | null;
  readonly collectorUserId: string | null;
  /** OQ-161: the sealed names (base64); null when there is no name or the subject's key was already shredded at issue. */
  readonly payerNameSealed?: string | null;
  readonly collectorNameSealed?: string | null;
}

export type ReceiptDeliveryOutcome = 'sent' | 'skipped_no_channel' | 'no_recipient';

/** RCT-01 / RCT-05: the document row of a receipt: its stored facts, the template it prints, its render and its delivery. */
export interface ReceiptDocumentRow {
  readonly receiptId: string;
  readonly facts: StoredReceiptFacts;
  readonly templateVersion: number | null;
  readonly pdfKey: string | null;
  readonly renderedReceiptVersion: number | null;
  readonly renderedAt: Date | null;
  readonly deliveredReceiptVersion: number | null;
  readonly deliveryOutcome: ReceiptDeliveryOutcome | null;
}

export interface ReceiptDocumentRepository {
  get(receiptId: string): Promise<ReceiptDocumentRow | null>;
  /** Writes the row once (facts and template version are fixed from then on); a second insert changes nothing. */
  insert(row: ReceiptDocumentRow): Promise<void>;
  /** Records a render of `receiptVersion` when it is newer than the one recorded; false otherwise. */
  markRendered(
    receiptId: string,
    render: { readonly pdfKey: string; readonly receiptVersion: number; readonly renderedAt: Date },
  ): Promise<boolean>;
  /** Records the delivery of `receiptVersion` when it is newer than the one recorded; false otherwise. */
  markDelivered(receiptId: string, receiptVersion: number, outcome: ReceiptDeliveryOutcome): Promise<boolean>;
}

/** A template image as the renderer embeds it (bytes, never a link: the renderer fetches nothing). */
export interface TemplateImage {
  readonly contentType: TemplateImageType;
  readonly bytes: Uint8Array;
}

/** RCT-04: the template content a document prints. */
export interface DocumentTemplateContent {
  readonly version: number;
  readonly footerText: string | null;
  readonly logo: TemplateImage | null;
  readonly signature: TemplateImage | null;
}
