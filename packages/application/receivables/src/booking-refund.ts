import { auditBy, must, systemRequest } from '@propsquare/application-kernel';
import {
  bookingRefundCredit,
  invoiceMachine,
  nextLedgerEntry,
  settlementOf,
  type InvoiceState,
} from '@propsquare/domain-receivables';
import { localDateInZone } from '@propsquare/shared-kernel';
import { releaseBooking } from './booking-reservations';
import { BOOKING_REFUND_CREDITED, type BookingRefundCreditedPayload } from './events';
import { SYSTEM_GATEWAY_ACTOR } from './online-engine';
import type { ReceivablesDeps, ReceivablesTx } from './ports';

/** Inbox consumer name (ADR-0006): stable, part of the dedupe key. */
export const BOOKING_REFUND_CONSUMER = 'receivables.booking-refund';
/** The Bookings event this consumer reads (BR-BKG-05, OQ-210). */
export const BOOKING_REFUND_DUE_EVENT = 'bookings.booking.refund-due.v1';

export type BookingRefundOutcome = 'credited' | 'released' | 'ignored' | 'duplicate';

/** One relayed `bookings.booking.refund-due.v1`, its payload parsed leniently by the worker. */
export interface BookingRefundEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: Record<string, unknown>;
}

/**
 * ADR-0006 (reordered delivery): the refund of a confirmed booking arrived before Receivables settled its confirmation, so there is
 * no booking invoice to credit yet. Thrown so the queue retries; nothing is written and no inbox row is recorded.
 */
export class BookingRefundNotReady extends Error {}

const PAISE = /^(0|[1-9]\d{0,18})$/;
const paise = (v: unknown): bigint | null => (typeof v === 'string' && PAISE.test(v) ? BigInt(v) : null);

const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new Error(`the receivables unit of work has no ${what}`);
  return v;
};

/**
 * I6 slice 5 (BR-BKG-05, OQ-210, OQ-212, OQ-217, BR-BIL-05, BR-BIL-08, BR-MNY-03, ADR-0006, ADR-0015): Receivables' consumer of
 * `bookings.booking.refund-due.v1`, each event in one receivables transaction with its inbox row.
 *
 * - With the booking's (non-cancelled) invoice: under the ADR-0015 order (the posting gate FOR SHARE, the account FOR UPDATE, the
 *   invoice FOR UPDATE) the refund becomes a `booking_refund` advance lot (at most the invoice total) and one `booking_refund`
 *   ledger row, referring to the invoice, with no document number; the invoice is never cancelled (BR-BIL-08). Whatever the
 *   invoice still owes (an unpaid add-to-invoice booking, a partial payment, a payment reversed since, OQ-217) is settled first
 *   from that lot by one credit application and its `credit_applied` row (BR-BIL-05 order: the booking invoice first), so only
 *   money the invoice actually received becomes free credit (the cap). One lot per booking invoice (migration 0102): a
 *   redelivery or a second event changes nothing. `receivables.booking-refund.credited.v1` and an audit row commit with it.
 * - Without an invoice, money still only reserved (a booking never confirmed, a `not_postable` charge, OQ-240) is released as
 *   ordinary credit and never gets a lot on top. A refund that arrives before the confirmation's settlement is retried.
 */
export class BookingRefunds {
  constructor(private readonly d: Pick<ReceivablesDeps, 'uow' | 'properties' | 'ids' | 'clock'>) {}

  async handle(e: BookingRefundEvent): Promise<BookingRefundOutcome> {
    if (e.propertyId === null) throw new Error(`bookings event ${e.eventId} has no property`);
    const propertyId = e.propertyId;
    const property = await this.d.properties.find(e.tenantId, propertyId);
    if (!property) throw new Error(`the property of bookings event ${e.eventId} is missing`);
    const bookingId = typeof e.payload.bookingId === 'string' ? e.payload.bookingId : null;
    const refund = paise(e.payload.refundMinor);
    const rejected = e.payload.status === 'rejected';
    return this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(BOOKING_REFUND_CONSUMER, e.eventId)) return 'duplicate' as const;
      const done = async (outcome: BookingRefundOutcome) => {
        await tx.inbox.record(BOOKING_REFUND_CONSUMER, e.eventId, e.tenantId);
        return outcome;
      };
      if (!bookingId || refund === null || refund === 0n) return done('ignored');
      const liveOfBooking = need(tx.invoices.liveOfBooking, 'booking invoice lookup');
      const found = await liveOfBooking.call(tx.invoices, bookingId);
      if (!found) return done(await this.withoutInvoice(tx, bookingId, rejected));
      if (found.status === 'cancelled') return done('ignored');
      return done(await this.credit(tx, e, property.timezone, bookingId, found.id, found.accountId, refund));
    });
  }

  /** OQ-212 / OQ-240: no invoice: release what stays reserved as ordinary credit, or wait for the settlement (retried). */
  private async withoutInvoice(tx: ReceivablesTx, bookingId: string, rejected: boolean): Promise<BookingRefundOutcome> {
    const charges = tx.bookingCharges;
    const charge = charges ? await charges.get(bookingId) : null;
    if (!charges || !charge) return 'ignored';
    if (charge.settlement === 'awaiting' && !(await charges.isClosed(bookingId)))
      throw new BookingRefundNotReady(
        `refund-due for booking ${bookingId} arrived before its booking invoice was settled; retried`,
      );
    await releaseBooking(tx, bookingId, rejected ? 'rejected' : 'cancelled', () => true);
    return 'released';
  }

  private async credit(
    tx: ReceivablesTx,
    e: BookingRefundEvent,
    timezone: string,
    bookingId: string,
    invoiceId: string,
    accountId: string,
    refund: bigint,
  ): Promise<BookingRefundOutcome> {
    // ADR-0015: the posting gate, the account, then the invoice.
    await tx.settings.lockGateForShare();
    const account = await tx.accounts.get(accountId, { forUpdate: true });
    if (!account) throw new Error(`booking ${bookingId}: the account ${accountId} of its invoice is missing`);
    const invoice = await tx.invoices.get(invoiceId, { forUpdate: true });
    if (!invoice) throw new Error(`booking ${bookingId}: its invoice ${invoiceId} is missing`);
    const lotOf = need(tx.credit.bookingRefundLotOf, 'booking refund lot lookup');
    if ((await lotOf.call(tx.credit, invoice.id)) !== null) return 'duplicate';
    if (invoice.status === 'cancelled') return 'ignored';
    const c = must(
      bookingRefundCredit({
        refundMinor: refund,
        invoiceTotalMinor: invoice.totalMinor,
        invoicePaidMinor: invoice.amountPaidMinor,
      }),
    );
    if (c.creditedMinor === 0n) return 'ignored';
    const now = this.d.clock.now();
    const today = localDateInZone(now, timezone);
    const meta = systemRequest(e.eventId);
    const lotId = this.d.ids.next();
    await tx.credit.insertLot({
      id: lotId,
      accountId: account.id,
      creditOn: today,
      originalMinor: c.creditedMinor,
      origin: 'booking_refund',
      refType: 'invoice',
      refId: invoice.id,
    });
    let step = must(
      nextLedgerEntry(
        { seq: account.ledgerSeq, balance: account.balanceMinor, advance: account.advanceBalanceMinor },
        { balanceDelta: 0n, advanceDelta: c.creditedMinor },
      ),
    );
    await tx.ledger.append({
      accountId: account.id,
      seq: step.seq,
      businessDate: today,
      entryType: 'booking_refund',
      refType: 'advance_credit',
      balanceDelta: 0n,
      advanceDelta: c.creditedMinor,
      balanceAfter: step.balanceAfter,
      advanceAfter: step.advanceAfter,
      refId: lotId,
    });
    await tx.accounts.advance(account.id, {
      balance: step.balanceAfter,
      advance: step.advanceAfter,
      ledgerSeq: step.seq,
    });
    if (c.appliedMinor > 0n) {
      const applicationId = this.d.ids.next();
      await tx.credit.insertApplication(
        {
          id: applicationId,
          accountId: account.id,
          lotId,
          invoiceId: invoice.id,
          reversesId: null,
          amountMinor: c.appliedMinor,
        },
        null,
      );
      step = must(
        nextLedgerEntry(
          { seq: step.seq, balance: step.balanceAfter, advance: step.advanceAfter },
          { balanceDelta: -c.appliedMinor, advanceDelta: -c.appliedMinor },
        ),
      );
      await tx.ledger.append({
        accountId: account.id,
        seq: step.seq,
        businessDate: today,
        entryType: 'credit_applied',
        refType: 'credit_application',
        balanceDelta: -c.appliedMinor,
        advanceDelta: -c.appliedMinor,
        balanceAfter: step.balanceAfter,
        advanceAfter: step.advanceAfter,
        refId: applicationId,
      });
      await tx.accounts.advance(account.id, {
        balance: step.balanceAfter,
        advance: step.advanceAfter,
        ledgerSeq: step.seq,
      });
      const allocated = invoice.amountPaidMinor + c.appliedMinor;
      // CLAUDE.md section 12: the settlement moves through the invoice machine, never by assignment.
      const settled = must(settlementOf(invoice.totalMinor, allocated));
      const status =
        settled === invoice.status
          ? invoice.status
          : must(invoiceMachine.transition(invoice.status as InvoiceState, settled));
      const saved = await tx.invoices.update(
        { ...invoice, status, amountPaidMinor: allocated, version: invoice.version + 1 },
        invoice.version,
      );
      if (!saved) throw new Error(`booking ${bookingId}: its invoice changed under the invoice lock`);
    }
    await tx.outbox.append({
      type: BOOKING_REFUND_CREDITED,
      tenantId: e.tenantId,
      propertyId: invoice.propertyId,
      aggregateId: lotId,
      payload: {
        bookingId,
        accountId: account.id,
        invoiceId: invoice.id,
        creditId: lotId,
        origin: 'booking_refund',
        requestedMinor: refund.toString(),
        creditedMinor: c.creditedMinor.toString(),
        appliedMinor: c.appliedMinor.toString(),
        creditedOn: today,
      } satisfies BookingRefundCreditedPayload,
    });
    await tx.audit.record({
      action: 'receivables.booking.refund_credited',
      entityType: 'advance_credit',
      entityId: lotId,
      tenantId: e.tenantId,
      propertyId: invoice.propertyId,
      ...auditBy(SYSTEM_GATEWAY_ACTOR, meta),
      after: {
        bookingId,
        invoiceId: invoice.id,
        requestedMinor: refund.toString(),
        creditedMinor: c.creditedMinor.toString(),
        appliedMinor: c.appliedMinor.toString(),
      },
    });
    return 'credited';
  }
}
