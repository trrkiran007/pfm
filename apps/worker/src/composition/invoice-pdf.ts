// The worker's binding of the invoice PDF port to the HTML template and the headless renderer (ADR-0003, OQ-79). The composition
// root may import infrastructure (CLAUDE.md section 4); the consumer itself sees only the application port.
import {
  renderInvoiceHtml,
  renderReceiptHtml,
  renderStatementHtml,
  S3ReceivablesObjectStore,
  type DocumentTemplateView,
  type InvoiceDocumentView,
  type ReceiptDocumentView,
  type ReceivablesS3Config,
  type StatementDocumentView,
} from '@propsquare/infrastructure-receivables';
import type {
  DocumentTemplateContent,
  InvoiceDocumentSnapshot,
  InvoicePdfRenderer,
  ReceiptPdfRenderer,
  ReceivablesObjectStore,
  StatementDocumentSnapshot,
  StatementPdfRenderer,
} from '@propsquare/application-receivables';
import { ChromiumPdfRenderer, type PdfRenderer } from './pdf-renderer';
import { qrMatrix } from '../render/qr';

/** The receipt the application hands the renderer (the domain's ReceiptDocument, through the application port). */
export type ReceiptDocument = Parameters<ReceiptPdfRenderer['renderReceipt']>[0];

/** RCT-04: the template content as the HTML embeds it (the image bytes as base64; nothing is fetched). */
export function templateView(t: DocumentTemplateContent | null | undefined): DocumentTemplateView | null {
  if (!t) return null;
  const image = (i: DocumentTemplateContent['logo']) =>
    i ? { contentType: i.contentType, base64: Buffer.from(i.bytes).toString('base64') } : null;
  return { footerText: t.footerText, logo: image(t.logo), signature: image(t.signature) };
}

/** RCT-03 / RCT-08: the receipt as the template reads it, with the QR of its verification link (none without a token). */
export function receiptDocumentView(d: ReceiptDocument, t: DocumentTemplateContent | null): ReceiptDocumentView {
  return {
    ...d,
    settled: d.settled.map((s) => ({ ...s })),
    qr: d.verification ? qrMatrix(d.verification.link) : null,
    template: templateView(t),
  };
}

/** The stored snapshot as the template reads it: the same facts, nothing read from the live catalogue (BR-BIL-03). */
export function invoiceDocumentView(s: InvoiceDocumentSnapshot, webBaseUrl: string): InvoiceDocumentView {
  return {
    invoiceId: s.invoiceId,
    number: s.number,
    cancelled: s.cancelled,
    cancelledOn: s.cancelledOn,
    issueDate: s.issueDate,
    dueDate: s.dueDate,
    entityLegalName: s.entityLegalName,
    entityTaxRegistration: s.entityTaxRegistration,
    billToName: s.billToName,
    unitLabel: s.unitLabel,
    lines: s.lines.map((l) => ({ ...l })),
    subtotalMinor: s.subtotalMinor,
    taxMinor: s.taxMinor,
    roundOffMinor: s.roundOffMinor,
    totalMinor: s.totalMinor,
    previousBalanceMinor: s.previousBalanceMinor,
    // m13 (fix 3, OQ-77): the deep link is absolute, from the configured web base (WEB_BASE_URL).
    deepLink: `${webBaseUrl.replace(/\/+$/, '')}${s.deepLink}`,
    // I5 slice 6 (RCT-04, OQ-100): the template in force when the invoice was posted, or none.
    template: templateView(s.template),
  };
}

/** The statement as the template reads it: the ledger's own lines and balances, nothing else. */
export function statementDocumentView(s: StatementDocumentSnapshot): StatementDocumentView {
  return {
    exportId: s.exportId,
    from: s.from,
    to: s.to,
    issuerName: s.issuerName,
    propertyName: s.propertyName,
    accountLabel: s.accountLabel,
    opening: { ...s.opening },
    lines: s.lines.map((l) => ({ ...l })),
    closing: { ...s.closing },
  };
}

/** The receivables documents (invoices and statements) rendered by headless Chromium (ADR-0003, OQ-79). */
export class ChromiumInvoicePdfRenderer implements InvoicePdfRenderer, StatementPdfRenderer, ReceiptPdfRenderer {
  constructor(
    private readonly pdf: PdfRenderer,
    /** m13: the web app's origin, from WEB_BASE_URL; the invoice's deep link is built on it. */
    private readonly webBaseUrl: string,
  ) {}

  async renderInvoice(snapshot: InvoiceDocumentSnapshot): Promise<Uint8Array> {
    return (await this.pdf.render(renderInvoiceHtml(invoiceDocumentView(snapshot, this.webBaseUrl)))).pdf;
  }

  /** RCT-01 / RCT-03 / RCT-08: one receipt, with its QR and template (I5 slice 6). */
  async renderReceipt(document: ReceiptDocument, template: DocumentTemplateContent | null): Promise<Uint8Array> {
    return (await this.pdf.render(renderReceiptHtml(receiptDocumentView(document, template)))).pdf;
  }

  async renderStatement(snapshot: StatementDocumentSnapshot): Promise<Uint8Array> {
    return (await this.pdf.render(renderStatementHtml(statementDocumentView(snapshot)))).pdf;
  }

  /** BIL-07: a worker shutdown closes the headless browser (the renderer closes its own browser, once or more). */
  async close(): Promise<void> {
    await this.pdf.close?.();
  }
}

/**
 * The worker's document deps: the headless renderer and the object store of the S3 settings (ADR-0009, API-07). `close` is
 * the shutdown hook: it closes the Chromium browser the renderer launched (BIL-07). `pdf` is for tests; production passes none.
 */
export function invoicePdfDeps(
  s3: ReceivablesS3Config,
  log: (line: Record<string, unknown>) => void,
  webBaseUrl: string,
  pdf: PdfRenderer = new ChromiumPdfRenderer(),
): {
  readonly renderer: InvoicePdfRenderer & StatementPdfRenderer & ReceiptPdfRenderer;
  readonly objects: ReceivablesObjectStore;
  readonly log: (line: Record<string, unknown>) => void;
  readonly close: () => Promise<void>;
} {
  const renderer = new ChromiumInvoicePdfRenderer(pdf, webBaseUrl);
  return { renderer, objects: new S3ReceivablesObjectStore(s3), log, close: () => renderer.close() };
}
