import { abortable, appError, AppErrorCodes, type RequestMeta } from '@propsquare/application-kernel';
import { err, ok, type Actor } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter } from './access';
import { DEFAULT_SIGNED_LINK_SECONDS } from '@propsquare/domain-receivables';
import type { R, ReceivablesDeps, ReceivablesObjectStore } from './ports';

/** BIL-07 / API-07: a signed link to one stored document, with the instant it stops working. */
export interface SignedDocumentLink {
  readonly url: string;
  readonly expiresAt: string;
}

/**
 * BIL-07 / ADR-0008 / API-07: the signed link to an invoice's rendered PDF. The invoice is found by its UUID under the
 * caller's permission (another tenant's or property's invoice is not found, with one denial row). While the worker has not
 * rendered the PDF the answer is 409 INVALID_STATE with the detail `pdf_not_rendered`: the document is not there yet.
 */
export class InvoiceDocumentLinks {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly objects: ReceivablesObjectStore,
  ) {}

  async invoicePdf(actor: Actor, propertyId: string, invoiceId: string, meta: RequestMeta): R<SignedDocumentLink> {
    const e = await enter(this.d, actor, propertyId, 'invoice:read', meta, { type: 'invoice', id: invoiceId });
    if (!e.ok) return e;
    const key = await auditDenialAfter(this.d, actor, 'invoice:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = await tx.invoices.get(invoiceId);
          if (!row) return deny({ type: 'invoice', id: invoiceId });
          // R1 / API-07: the lifetime is the property's stored setting, read in this transaction.
          const stored = await tx.settings.get();
          return ok({ key: row.pdfKey ?? null, lifetime: stored?.signedLinkSeconds ?? DEFAULT_SIGNED_LINK_SECONDS });
        }),
      ),
    );
    if (!key.ok) return key;
    if (key.value.key === null)
      return err(
        appError(AppErrorCodes.INVALID_STATE, 'The invoice PDF is not rendered yet (BIL-07)', [
          { reason: 'pdf_not_rendered' },
        ]),
      );
    const link = await this.objects.presignGet(key.value.key, key.value.lifetime);
    return ok({ url: link.url, expiresAt: link.expiresAt });
  }
}
