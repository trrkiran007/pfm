import type { NotificationChannel, NotificationPort, NotificationRequest } from '@propsquare/application-kernel';
import type { Clock } from '@propsquare/shared-kernel';
import type { BillingParties, ReceivablesUnitOfWork } from './ports';
import { INVOICE_POSTED, PAYMENT_SUCCEEDED, RECEIPT_RENDERED, RECEIPT_REPRINT_RENDERED } from './events';
import type { ReceiptDeliveryOutcome } from './document-ports';

/** The consumer name the receivables notifier records in the inbox (ADR-0006, one name for the context). */
export const RECEIVABLES_NOTIFIER_CONSUMER = 'receivables.notifier';
/** The stable template key of the resident's invoice notice (the templates themselves arrive in I7). */
export const INVOICE_ISSUED_TEMPLATE = 'receivables.invoice.issued';

export type ReceivablesNotifyOutcome =
  | 'sent'
  | 'duplicate'
  | 'no_recipient'
  | 'opening'
  | 'not_paid_meanwhile'
  | 'skipped_no_channel'
  | 'stale'
  // I5 slice 9 (RCT-07): a re-print is collected by staff, never sent.
  | 'print_only';

/** I5 slice 9 (RCT-07): the stable template key of a re-sent duplicate copy (the templates arrive in I7). */
export const RECEIPT_DUPLICATE_TEMPLATE = 'receivables.receipt.duplicate';

export interface ReceiptReprintRenderedInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly payload: { readonly reprintId: string; readonly receiptId: string; readonly kind: 'print' | 'resend' };
}

/** RCT-05: the stable template keys of the payer's receipt notice, per state (the templates arrive in I7). */
export const RECEIPT_TEMPLATE_KEYS = {
  issued: 'receivables.receipt.issued',
  provisional: 'receivables.receipt.provisional',
  cancelled: 'receivables.receipt.cancelled',
} as const;

/** The channels the notification port carries (OQ-12); a plan channel outside them (WhatsApp until I7) is not used. */
const PORT_CHANNELS: readonly NotificationChannel[] = ['in_app', 'email', 'sms', 'push'];

export interface ReceiptRenderedInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly payload: {
    readonly receiptId: string;
    readonly paymentId: string;
    readonly accountId: string;
    readonly state: 'provisional' | 'issued' | 'cancelled';
    readonly receiptVersion: number;
  };
}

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
    return [INVOICE_POSTED, PAYMENT_SUCCEEDED, RECEIPT_RENDERED, RECEIPT_REPRINT_RENDERED];
  }

  constructor(
    private readonly d: {
      readonly uow: ReceivablesUnitOfWork;
      readonly notifications: NotificationPort;
      /**
       * I5 slice 4 fix (OQ-145): the primary billing contact of a unit account (residency's published query) and the instant it
       * is asked for. The worker's composition root always binds both; the invoice notice does not use them, so its older
       * callers may omit them (a unit account's contact is then not reached).
       */
      readonly contacts?: Pick<BillingParties, 'primaryOccupants'>;
      readonly clock?: Clock;
      /**
       * I5 slice 6 (RCT-05, OQ-108): the channels the tenant's plan enables (tenancy's published query). Without it no channel is
       * enabled, so a receipt notice is recorded `skipped_no_channel` (the receipt stays under /me).
       */
      readonly channels?: { enabled(tenantId: string): Promise<readonly string[]> };
    },
  ) {}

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
   * BR-PAY-03 / OQ-145 (I5 slice 4 fix): an online payment whose invoices were paid meanwhile became advance credit, so the
   * account's primary billing contact (the member of a member account, or a unit's primary occupant now) and the staff member who
   * opened the order are told; a consumer who opened their own order is reached as the billing contact. Any other succeeded
   * payment sends nothing. This consumer runs on the outbox event, never inside the posting transaction; the contact is read
   * before its transaction. The data carries ids and paise only.
   */
  async handlePaymentSucceeded(input: PaymentSucceededInput): Promise<ReceivablesNotifyOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const advance = /^\d+$/.test(input.payload.advanceMinor) ? BigInt(input.payload.advanceMinor) : 0n;
    const relevant = input.payload.channel === 'online' && advance > 0n;
    const read = relevant
      ? await this.d.uow.run(scope, async (tx) => {
          const payment = await tx.payments.get(input.payload.paymentId);
          const account = payment ? await tx.accounts.get(payment.accountId) : null;
          return { payment, account };
        })
      : { payment: null, account: null };
    let contact: string | null = read.account?.memberId ?? null;
    if (!contact && read.account?.unitId && this.d.contacts && this.d.clock) {
      const occupants = await this.d.contacts.primaryOccupants(
        input.tenantId,
        input.propertyId,
        [read.account.unitId],
        this.d.clock.now(),
      );
      contact = occupants.find((o) => o.unitId === read.account?.unitId)?.memberId ?? null;
    }
    const payment = read.payment;
    const data = { paymentId: input.payload.paymentId, advanceMinor: advance.toString() };
    const sends: NotificationRequest[] = [];
    if (payment && contact)
      sends.push({
        tenantId: input.tenantId,
        propertyId: input.propertyId,
        recipient: { memberId: contact },
        templateKey: PAYMENT_PAID_MEANWHILE_TEMPLATE,
        data,
        idempotencyKey: `${input.eventId}:billing-contact`,
      });
    if (payment && payment.openedBy === 'staff' && payment.recordedBy)
      sends.push({
        tenantId: input.tenantId,
        propertyId: input.propertyId,
        recipient: { userId: payment.recordedBy },
        templateKey: PAYMENT_PAID_MEANWHILE_TEMPLATE,
        data,
        idempotencyKey: `${input.eventId}:opener`,
      });
    return this.d.uow.run(scope, async (tx) => {
      if (await tx.inbox.seen(this.consumer, input.eventId)) return 'duplicate';
      for (const send of sends) await this.d.notifications.send(send);
      await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
      if (!relevant) return 'not_paid_meanwhile';
      return sends.length > 0 ? 'sent' : 'no_recipient';
    });
  }

  /**
   * RCT-05 / OQ-12 / OQ-108 (I5 slice 6): a rendered receipt goes to its payer (the member stored with the receipt's facts) on
   * each channel the tenant's plan enables that the port carries, once per receipt version (an older version than the one
   * delivered sends nothing). With no such channel nothing is sent and `skipped_no_channel` is recorded; with no payer,
   * `no_recipient`. The receipt is always listed under /me whatever happens here. The data carries ids and the state only.
   */
  async handleReceiptRendered(input: ReceiptRenderedInput): Promise<ReceivablesNotifyOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const enabled = this.d.channels ? await this.d.channels.enabled(input.tenantId) : [];
    const channels = PORT_CHANNELS.filter((c) => enabled.includes(c)).sort(
      (a, b) => enabled.indexOf(a) - enabled.indexOf(b),
    );
    return this.d.uow.run(scope, async (tx) => {
      if (await tx.inbox.seen(this.consumer, input.eventId)) return 'duplicate';
      const doc = await tx.receiptDocuments.get(input.payload.receiptId);
      const record = async (outcome: ReceiptDeliveryOutcome | null, answer: ReceivablesNotifyOutcome) => {
        if (outcome)
          await tx.receiptDocuments.markDelivered(input.payload.receiptId, input.payload.receiptVersion, outcome);
        await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
        return answer;
      };
      if (!doc || (doc.deliveredReceiptVersion !== null && doc.deliveredReceiptVersion >= input.payload.receiptVersion))
        return record(null, 'stale');
      const payer = doc.facts.payerMemberId;
      if (!payer) return record('no_recipient', 'no_recipient');
      if (channels.length === 0) return record('skipped_no_channel', 'skipped_no_channel');
      for (const channel of channels)
        await this.d.notifications.send({
          tenantId: input.tenantId,
          propertyId: input.propertyId,
          recipient: { memberId: payer },
          templateKey: RECEIPT_TEMPLATE_KEYS[input.payload.state],
          channel,
          data: {
            receiptId: input.payload.receiptId,
            state: input.payload.state,
            receiptVersion: input.payload.receiptVersion,
          },
          // C3: one key per channel, so an adapter that dedupes on the key alone still sends every channel once.
          idempotencyKey: `${input.eventId}:${channel}`,
        });
      return record('sent', 'sent');
    });
  }
  /**
   * I5 slice 9 (RCT-07, RCT-05, OQ-108): a rendered duplicate copy of kind `resend` goes to the receipt's payer (the member stored
   * with its facts at issue) on each enabled channel the port carries, once per copy; the outcome is recorded on the copy. A
   * re-print is collected by staff and sends nothing. The data carries ids only.
   */
  async handleReprintRendered(input: ReceiptReprintRenderedInput): Promise<ReceivablesNotifyOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const enabled =
      input.payload.kind === 'resend' && this.d.channels ? await this.d.channels.enabled(input.tenantId) : [];
    const channels = PORT_CHANNELS.filter((c) => enabled.includes(c)).sort(
      (a, b) => enabled.indexOf(a) - enabled.indexOf(b),
    );
    return this.d.uow.run(scope, async (tx) => {
      if (await tx.inbox.seen(this.consumer, input.eventId)) return 'duplicate';
      const done = async (outcome: ReceiptDeliveryOutcome | null, answer: ReceivablesNotifyOutcome) => {
        if (outcome) await tx.receiptReprints.markDelivered(input.payload.reprintId, outcome);
        await tx.inbox.record(this.consumer, input.eventId, input.tenantId);
        return answer;
      };
      const copy = await tx.receiptReprints.get(input.payload.reprintId);
      if (!copy || copy.receiptId !== input.payload.receiptId || copy.deliveryOutcome !== null)
        return done(null, 'stale');
      if (copy.kind !== 'resend') return done(null, 'print_only');
      const doc = await tx.receiptDocuments.get(copy.receiptId);
      const payer = doc?.facts.payerMemberId ?? null;
      if (!payer) return done('no_recipient', 'no_recipient');
      if (channels.length === 0) return done('skipped_no_channel', 'skipped_no_channel');
      for (const channel of channels)
        await this.d.notifications.send({
          tenantId: input.tenantId,
          propertyId: input.propertyId,
          recipient: { memberId: payer },
          templateKey: RECEIPT_DUPLICATE_TEMPLATE,
          channel,
          data: { receiptId: copy.receiptId, reprintId: copy.id },
          idempotencyKey: `${input.eventId}:${channel}`,
        });
      return done('sent', 'sent');
    });
  }
}
