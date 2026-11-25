import type { NotificationPort } from '@propsquare/application-kernel';
import type { ReceivablesUnitOfWork } from './ports';
import { INVOICE_POSTED } from './events';

/** The consumer name the receivables notifier records in the inbox (ADR-0006, one name for the context). */
export const RECEIVABLES_NOTIFIER_CONSUMER = 'receivables.notifier';
/** The stable template key of the resident's invoice notice (the templates themselves arrive in I7). */
export const INVOICE_ISSUED_TEMPLATE = 'receivables.invoice.issued';

export type ReceivablesNotifyOutcome = 'sent' | 'duplicate' | 'no_recipient' | 'opening';

export interface InvoicePostedInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly payload: { readonly invoiceId: string };
}

/**
 * I4 slice 6 (BIL-06, OQ-12, BR-COM-04): the receivables notifier. A posted invoice tells its bill-to member that it is
 * issued. A vacant unit with no bill-to person sends nothing, and an opening invoice (OQ-92) sends nothing. The send and the inbox row share one transaction: a failed
 * send rolls the record back and the queue retries the event (at most the attempts of BR-COM-04). The data carries ids,
 * the due date and the paise of the total only (CLAUDE.md section 10).
 */
export class ReceivablesNotifier {
  readonly consumer = RECEIVABLES_NOTIFIER_CONSUMER;

  /** The event types the notifier subscribes to. */
  static get eventTypes(): readonly string[] {
    return [INVOICE_POSTED];
  }

  constructor(private readonly d: { readonly uow: ReceivablesUnitOfWork; readonly notifications: NotificationPort }) {}

  async handleInvoicePosted(input: InvoicePostedInput): Promise<ReceivablesNotifyOutcome> {
    return this.d.uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(this.consumer, input.eventId)) return 'duplicate';
      const invoice = await tx.invoices.get(input.payload.invoiceId);
      if (!invoice || invoice.billToMemberId === null) {
        await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
        return 'no_recipient';
      }
      // O4 (OQ-92): an opening balance is carried over, not issued to the resident now; no notice goes out for it.
      if (invoice.source === 'opening') {
        await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
        return 'opening';
      }
      await this.d.notifications.send({
        tenantId: input.tenantId,
        propertyId: input.propertyId,
        recipient: { memberId: invoice.billToMemberId },
        templateKey: INVOICE_ISSUED_TEMPLATE,
        data: {
          invoiceId: invoice.id,
          dueDate: invoice.dueDate,
          totalMinor: invoice.totalMinor.toString(),
        },
        idempotencyKey: input.eventId,
      });
      await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
      return 'sent';
    });
  }
}
