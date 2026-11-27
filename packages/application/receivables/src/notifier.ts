import type { NotificationPort } from '@propsquare/application-kernel';
import type { ReceivablesUnitOfWork } from './ports';
import { INVOICE_POSTED, PAYMENT_SUCCEEDED } from './events';

/** The consumer name the receivables notifier records in the inbox (ADR-0006, one name for the context). */
export const RECEIVABLES_NOTIFIER_CONSUMER = 'receivables.notifier';
/** The stable template key of the resident's invoice notice (the templates themselves arrive in I7). */
export const INVOICE_ISSUED_TEMPLATE = 'receivables.invoice.issued';

export type ReceivablesNotifyOutcome = 'sent' | 'duplicate' | 'no_recipient' | 'opening' | 'not_paid_meanwhile';

/** BR-PAY-03: the stable template key of the payer's notice that an online payment became advance credit (templates in I7). */
export const PAYMENT_PAID_MEANWHILE_TEMPLATE = 'receivables.payment.paid-meanwhile';

export interface PaymentSucceededInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly payload: {
    readonly paymentId: string;
    readonly channel: 'offline' | 'online';
    readonly advanceMinor: string;
  };
}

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
    return [INVOICE_POSTED, PAYMENT_SUCCEEDED];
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

  /**
   * BR-PAY-03 (I5 slice 4): an online payment whose invoices were paid meanwhile became advance credit, so its payer is told. The
   * payer is the user who opened the order. Any other succeeded payment sends nothing. The data carries ids and paise only.
   */
  async handlePaymentSucceeded(input: PaymentSucceededInput): Promise<ReceivablesNotifyOutcome> {
    return this.d.uow.run({ tenantId: input.tenantId, propertyId: input.propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(this.consumer, input.eventId)) return 'duplicate';
      const advance = /^\d+$/.test(input.payload.advanceMinor) ? BigInt(input.payload.advanceMinor) : 0n;
      if (input.payload.channel !== 'online' || advance === 0n) {
        await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
        return 'not_paid_meanwhile';
      }
      const payment = await tx.payments.get(input.payload.paymentId);
      if (!payment || payment.recordedBy === null) {
        await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
        return 'no_recipient';
      }
      await this.d.notifications.send({
        tenantId: input.tenantId,
        propertyId: input.propertyId,
        recipient: { userId: payment.recordedBy },
        templateKey: PAYMENT_PAID_MEANWHILE_TEMPLATE,
        data: { paymentId: payment.id, advanceMinor: advance.toString() },
        idempotencyKey: input.eventId,
      });
      await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
      return 'sent';
    });
  }
}
