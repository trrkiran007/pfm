import type { ReceivablesObjectStore, ReceivablesUnitOfWork } from './ports';

/** OQ-322 / ADR-0008: the attachment's file name: never a receipt number. */
export const RECEIPT_ATTACHMENT_PDF_NAME = 'receipt.pdf';

/**
 * I7 slice 5 (COM-02, OQ-322): Receivables' published read of a receipt's rendered PDF, for the email of a receipt notice. By
 * UUID only, under the tenant's and property's RLS. The PDF is the one rendered for the receipt's current version (a
 * cancellation not yet re-rendered answers null, so the dispatch retries rather than attach the wrong state); a duplicate's is
 * its copy's, only when the copy belongs to the receipt. Null when nothing fits; the bytes are never stored by the caller.
 */
export class ReceiptAttachmentQuery {
  constructor(
    private readonly d: {
      readonly uow: ReceivablesUnitOfWork;
      readonly objects: Pick<ReceivablesObjectStore, 'getObject'>;
    },
  ) {}

  async receiptPdf(
    tenantId: string,
    propertyId: string,
    ref: { readonly receiptId: string; readonly reprintId: string | null },
    opts: { readonly receiptVersion?: number | null } = {},
  ): Promise<{ readonly fileName: string; readonly content: Uint8Array } | 'not_current' | null> {
    const key = await this.d.uow.run({ tenantId, propertyId, userId: null }, async (tx) => {
      const receipt = await tx.receipts.get(ref.receiptId);
      if (!receipt) return null;
      // OQ-394 (R35): the notice names its receipt version; once the receipt moved on, that version's PDF is not current.
      const named = opts.receiptVersion ?? null;
      if (!ref.reprintId && named !== null && receipt.version > named) return 'not_current' as const;
      if (ref.reprintId) {
        const copy = await tx.receiptReprints.get(ref.reprintId);
        return copy && copy.receiptId === receipt.id ? copy.pdfKey : null;
      }
      const doc = await tx.receiptDocuments.get(receipt.id);
      if (!doc?.pdfKey || doc.renderedReceiptVersion === null || doc.renderedReceiptVersion < receipt.version)
        return null;
      return doc.pdfKey;
    });
    if (key === 'not_current') return key;
    if (!key || !this.d.objects.getObject) return null;
    const content = await this.d.objects.getObject(key);
    return content ? { fileName: RECEIPT_ATTACHMENT_PDF_NAME, content } : null;
  }
}
