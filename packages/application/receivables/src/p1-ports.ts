import type { Page, PageRequest } from '@propsquare/application-kernel';
import type { SettlementOutcome, SettlementPayment } from '@propsquare/domain-receivables';
import type { LocalDate } from '@propsquare/shared-kernel';
import type { ReceiptDeliveryOutcome } from './document-ports';

/**
 * I5 slice 9 ports (PAY-11, RCT-07; Q-12 P1 behind flags). Bound in infrastructure and proved over PostgreSQL. Ids only cross
 * them: no file content, no name, no number.
 */

// ---------- PAY-11 settlement report import (migration 0081) ----------

/** One import of a settlement report file. Never changed once written; a second import of the same file is this one. */
export interface SettlementImportRow {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly collectingEntityId: string;
  /** The UUID object key the file was uploaded under (ADR-0008); the file itself is never read back by an API answer. */
  readonly uploadKey: string;
  /** The SHA-256 of the file's bytes, hex: the idempotency key of an import (same content twice = one import). */
  readonly fileSha256: string;
  readonly periodFrom: LocalDate;
  readonly periodTo: LocalDate;
  /** I5 slice 9 fix (R6, migration 0086): the property's settlement lag the import was matched with (days). */
  readonly settlementLagDays: number;
  readonly lineCount: number;
  readonly counts: Readonly<Record<SettlementOutcome, number>>;
  readonly flagged: number;
  readonly importedBy: string;
  readonly createdAt: Date;
}

/** One outcome of an import: a line of the file, or one of our payments it did not name (`missing`, no line). */
export interface SettlementLineRow {
  readonly id: string;
  readonly importId: string;
  /** The order of the outcome in the import (file order, then the missing payments). */
  readonly position: number;
  readonly lineNo: number | null;
  readonly entryType: string | null;
  readonly gatewayPaymentId: string | null;
  readonly paymentId: string | null;
  readonly outcome: SettlementOutcome;
  readonly reportedMinor: bigint | null;
  readonly expectedMinor: bigint | null;
  readonly feeMinor: bigint | null;
  readonly taxMinor: bigint | null;
}

export interface SettlementRepository {
  /** The import of a file already imported in this property (its content hash), or null. */
  byFile(fileSha256: string): Promise<SettlementImportRow | null>;
  /** I5 slice 9 fix (C3, migration 0085): the import made from an upload key, or null (a key is used for one import only). */
  byUploadKey(uploadKey: string): Promise<SettlementImportRow | null>;
  /**
   * Writes an import and its lines; false (nothing written) when the same file or the same upload key was imported meanwhile (the
   * unique hash and, C3, the unique upload key).
   */
  insert(row: SettlementImportRow, lines: readonly SettlementLineRow[]): Promise<boolean>;
  get(id: string): Promise<SettlementImportRow | null>;
  /** Newest first, cursor pagination. */
  page(request: PageRequest): Promise<Page<SettlementImportRow>>;
  /** The lines of one import in their order, optionally one outcome only. */
  linesPage(
    importId: string,
    request: PageRequest,
    outcome: SettlementOutcome | null,
  ): Promise<Page<SettlementLineRow>>;
  /**
   * Our captured online payments (state `success` or `reversed`, a gateway payment id) of the collecting entity's gateway
   * credentials whose capture fell on a property-local day from `from` to `to`; the expected amount is the order amount
   * (amount plus convenience fee, PAY-09) and `capturedOn` the property-local day of the capture (R6).
   */
  capturedOnline(input: {
    readonly collectingEntityId: string;
    readonly from: LocalDate;
    readonly to: LocalDate;
    readonly timeZone: string;
  }): Promise<SettlementPayment[]>;
  /** Our captured online payments of the entity's credentials with one of these gateway payment ids (any day). */
  byGatewayIds(
    collectingEntityId: string,
    gatewayPaymentIds: readonly string[],
    timeZone: string,
  ): Promise<SettlementPayment[]>;
}

// ---------- RCT-07 duplicate copies of receipts (migration 0082) ----------

export type ReceiptReprintKind = 'print' | 'resend';
export const RECEIPT_REPRINT_KINDS: readonly ReceiptReprintKind[] = ['print', 'resend'];

/** One duplicate copy: requested by staff, rendered by the worker under its own key, and for a re-send delivered once. */
export interface ReceiptReprintRow {
  readonly id: string;
  readonly receiptId: string;
  readonly kind: ReceiptReprintKind;
  readonly requestedBy: string;
  /** The receipt version at the request (display; the copy prints the state when it renders). */
  readonly receiptVersion: number;
  /** I5 slice 9 fix (C8, migration 0087): the receipt version the copy printed, recorded with its render; null until rendered. */
  readonly renderedReceiptVersion: number | null;
  readonly pdfKey: string | null;
  readonly renderedAt: Date | null;
  readonly deliveryOutcome: ReceiptDeliveryOutcome | null;
  readonly createdAt: Date;
}

export interface ReceiptReprintRepository {
  insert(row: ReceiptReprintRow): Promise<void>;
  get(id: string): Promise<ReceiptReprintRow | null>;
  /** The copies of one receipt, newest first (at most `limit`). */
  ofReceipt(receiptId: string, limit: number): Promise<ReceiptReprintRow[]>;
  /**
   * Records the render once (only while no key is recorded) with the receipt version it printed (C8); false when it was recorded
   * already.
   */
  markRendered(id: string, pdfKey: string, renderedAt: Date, renderedReceiptVersion: number): Promise<boolean>;
  /** Records a re-send's delivery once; false when it was recorded already. */
  markDelivered(id: string, outcome: ReceiptDeliveryOutcome): Promise<boolean>;
}
