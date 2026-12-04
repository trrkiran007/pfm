import { auditBy, must, systemRequest } from '@propsquare/application-kernel';
import {
  bookingRefundCredit,
  invoiceMachine,
  partialReservationRelease,
  nextLedgerEntry,
  settlementOf,
  type InvoiceState,
} from '@propsquare/domain-receivables';
import { localDateInZone } from '@propsquare/shared-kernel';
import { releaseBooking } from './booking-reservations';
import { otherBookingLotMinor } from './deposit-release';
import { BOOKING_REFUND_CREDITED, type BookingRefundCreditedPayload } from './events';
import { SYSTEM_GATEWAY_ACTOR } from './online-engine';
import type { CreditReservationRow, GatewayMonitor, ReceivablesDeps, ReceivablesTx } from './ports';

/** Inbox consumer name (ADR-0006): stable, part of the dedupe key. */
export const BOOKING_REFUND_CONSUMER = 'receivables.booking-refund';
/** The Bookings event this consumer reads (BR-BKG-05, OQ-210). */
export const BOOKING_REFUND_DUE_EVENT = 'bookings.booking.refund-due.v1';

/**
 * `unplaced` (F2, F7): a refund Receivables cannot place (an invoiced charge whose invoice is gone, or no charge kept): recorded
 * and alerted, never a quiet release.
 */
export type BookingRefundOutcome = 'credited' | 'released' | 'ignored' | 'duplicate' | 'unplaced';

/** NFR-13 (ids only): a refund-due Receivables cannot place (F2, F7). */
export const BOOKING_REFUND_UNPLACED_ALERT = 'receivables_booking_refund_unplaced';
/** NFR-13 (ids only): a not_postable booking's money left reserved beyond its refund for the OQ-264 staff exit (F3). */
export const BOOKING_REFUND_PARTLY_HELD_ALERT = 'receivables_booking_refund_partly_held';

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

/** F5 (OQ-212): the statuses a booking leaves before any confirmation (its money was only ever reserved). */
const NEVER_CONFIRMED: ReadonlySet<string> = new Set(['held', 'pending_approval']);

interface RefundFacts {
  readonly bookingId: string;
  readonly refund: bigint;
  readonly rejected: boolean;
  /** F5: a rejection, or a cancellation that left held or pending approval. */
  readonly neverConfirmed: boolean;
}

interface Handled {
  readonly outcome: BookingRefundOutcome;
  readonly alert?: string;
}

/**
 * I6 slice 5 (BR-BKG-05, OQ-210, OQ-212, OQ-217, BR-BIL-05, BR-BIL-08, BR-MNY-03, ADR-0006, ADR-0015) and its fix pass (F2, F3, F5,
 * F6, F7; OQ-262, OQ-264, OQ-274): Receivables' consumer of `bookings.booking.refund-due.v1`, each event in one receivables
 * transaction with its inbox row. The booking lock the settlement and the credit reservation take (OQ-262) comes first, so the
 * invoice and the charge are read with no settlement half done; then:
 *
 * - With the booking's (non-cancelled) invoice: under the ADR-0015 order (the posting gate FOR SHARE, the account FOR UPDATE, the
 *   invoice FOR UPDATE) the refund becomes a `booking_refund` advance lot (at most the invoice total) and one `booking_refund`
 *   ledger row, referring to the invoice, with no document number; the invoice is never cancelled (BR-BIL-08). Whatever the
 *   invoice still owes is settled first from that lot by one credit application and its `credit_applied` row (BR-BIL-05 order),
 *   so only money the invoice actually received becomes free credit (the cap). One lot per booking invoice (migration 0102). The
 *   account is the invoice's (F7).
 * - Otherwise the charge decides: `awaiting` money of a booking never confirmed (a rejection, or a cancellation that left held or
 *   pending approval) is closed and released at once (F5), whichever of this event and the settlement's comes first; a confirmed
 *   booking's refund before its settlement is retried (`BookingRefundNotReady`); `not_postable` releases only the refund and keeps
 *   the rest reserved for the OQ-264 staff exit, alerted (F3); `released` reports what an earlier release gave back; `invoiced`
 *   without its invoice, or no charge at all, is `unplaced` and alerted (F2, F7).
 * - `receivables.booking-refund.credited.v1` leaves on every path that gave money back (F6: `invoiceId` null on a release).
 */
export class BookingRefunds {
  constructor(
    private readonly d: Pick<ReceivablesDeps, 'uow' | 'properties' | 'ids' | 'clock'>,
    private readonly monitor?: GatewayMonitor,
  ) {}

  async handle(e: BookingRefundEvent): Promise<BookingRefundOutcome> {
    if (e.propertyId === null) throw new Error(`bookings event ${e.eventId} has no property`);
    const propertyId = e.propertyId;
    const property = await this.d.properties.find(e.tenantId, propertyId);
    if (!property) throw new Error(`the property of bookings event ${e.eventId} is missing`);
    const bookingId = typeof e.payload.bookingId === 'string' ? e.payload.bookingId : null;
    const refund = paise(e.payload.refundMinor);
    const rejected = e.payload.status === 'rejected';
    const previous = e.payload.previousStatus;
    const result = await this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(BOOKING_REFUND_CONSUMER, e.eventId)) return { outcome: 'duplicate' } as Handled;
      const done = async (h: Handled): Promise<Handled> => {
        await tx.inbox.record(BOOKING_REFUND_CONSUMER, e.eventId, e.tenantId);
        return h;
      };
      if (!bookingId || refund === null || refund === 0n) return done({ outcome: 'ignored' });
      const facts: RefundFacts = {
        bookingId,
        refund,
        rejected,
        neverConfirmed: rejected || (typeof previous === 'string' && NEVER_CONFIRMED.has(previous)),
      };
      // F2 (OQ-262): the booking lock first, so the settlement is either committed or not started when the reads run.
      const charges = need(tx.bookingCharges, 'booking charges');
      await charges.lockBooking(bookingId);
      const liveOfBooking = need(tx.invoices.liveOfBooking, 'booking invoice lookup');
      const found = await liveOfBooking.call(tx.invoices, bookingId);
      if (found)
        return done({
          outcome: await this.credit(tx, e, property.timezone, bookingId, found.id, found.accountId, refund),
        });
      return done(await this.withoutInvoice(tx, e, property.timezone, facts));
    });
    if (result.alert && bookingId) this.monitor?.alert(result.alert, { tenantId: e.tenantId, propertyId, bookingId });
    return result.outcome;
  }

  /** F2 / F3 / F5 / F6: no booking invoice: the charge state decides, under the booking lock. */
  private async withoutInvoice(
    tx: ReceivablesTx,
    e: BookingRefundEvent,
    timezone: string,
    f: RefundFacts,
  ): Promise<Handled> {
    const charges = need(tx.bookingCharges, 'booking charges');
    const charge = await charges.get(f.bookingId);
    if (!charge) return { outcome: 'unplaced', alert: BOOKING_REFUND_UNPLACED_ALERT };
    switch (charge.settlement) {
      case 'invoiced':
        return { outcome: 'unplaced', alert: BOOKING_REFUND_UNPLACED_ALERT };
      case 'not_postable':
        return this.releasePart(tx, e, timezone, f);
      case 'released':
        return this.reportReleased(tx, e, timezone, f);
      case 'awaiting': {
        if (!(await charges.isClosed(f.bookingId))) {
          if (!f.neverConfirmed)
            throw new BookingRefundNotReady(
              `refund-due for booking ${f.bookingId} arrived before its booking invoice was settled; retried`,
            );
          // F5 (OQ-262): closed under the booking lock, as the settlement consumer would, so a later reservation is refused.
          await charges.close(f.bookingId, f.rejected ? 'rejected' : 'cancelled');
        }
        const before = await this.liveOf(tx, f.bookingId);
        await releaseBooking(tx, f.bookingId, f.rejected ? 'rejected' : 'cancelled', () => true);
        const after = await this.liveOf(tx, f.bookingId);
        const released = before.filter((r) => !after.some((x) => x.id === r.id));
        return this.announceRelease(tx, e, timezone, f, released);
      }
    }
  }

  private async liveOf(tx: ReceivablesTx, bookingId: string): Promise<CreditReservationRow[]> {
    return tx.credit.liveReservationsOf ? tx.credit.liveReservationsOf(bookingId) : [];
  }

  /**
   * F3 (BR-BKG-05, OQ-264): a confirmed booking whose invoice could not be posted keeps its money reserved; its cancellation
   * releases only the refund as ordinary credit. Under the posting gate and the accounts' locks (ADR-0015) every live reservation
   * is released and the kept amount reserved again (append-only rows), the oldest first; a kept remainder is alerted for staff.
   */
  private async releasePart(
    tx: ReceivablesTx,
    e: BookingRefundEvent,
    timezone: string,
    f: RefundFacts,
  ): Promise<Handled> {
    const live = await this.liveOf(tx, f.bookingId);
    if (live.length === 0) return { outcome: 'ignored' };
    await tx.settings.lockGateForShare();
    await tx.accounts.getMany([...new Set(live.map((r) => r.accountId))].sort(), { forUpdate: true });
    const locked = await this.liveOf(tx, f.bookingId);
    const plan = must(partialReservationRelease(locked, f.refund));
    if (plan.releaseIds.length === 0) return { outcome: 'ignored' };
    const release = need(tx.credit.releaseReservations, 'reservation releases');
    const reserve = need(tx.credit.insertReservations, 'reservation writes');
    await release.call(tx.credit, plan.releaseIds, 'cancelled');
    const byId = new Map(locked.map((r) => [r.id, r] as const));
    if (plan.rereserve.length > 0)
      await reserve.call(
        tx.credit,
        plan.rereserve.map((k) => {
          const from = byId.get(k.fromId) as CreditReservationRow;
          return { ...from, id: this.d.ids.next(), amountMinor: k.amountMinor };
        }),
      );
    const announced = await this.announce(tx, e, timezone, f, locked[0] as CreditReservationRow, plan.releasedMinor);
    return plan.keptMinor > 0n ? { ...announced, alert: BOOKING_REFUND_PARTLY_HELD_ALERT } : announced;
  }

  /** F6 (OQ-274): an earlier release (the settlement consumer's) gave the money back: the member is told what it was. */
  private async reportReleased(
    tx: ReceivablesTx,
    e: BookingRefundEvent,
    timezone: string,
    f: RefundFacts,
  ): Promise<Handled> {
    const rows = tx.credit.releasedReservationsOf ? await tx.credit.releasedReservationsOf(f.bookingId) : [];
    const reason = f.rejected ? 'rejected' : 'cancelled';
    return this.announceRelease(
      tx,
      e,
      timezone,
      f,
      rows.filter((r) => r.reason === reason),
    );
  }

  private async announceRelease(
    tx: ReceivablesTx,
    e: BookingRefundEvent,
    timezone: string,
    f: RefundFacts,
    released: readonly CreditReservationRow[],
  ): Promise<Handled> {
    const first = released[0];
    if (!first) return { outcome: 'released' };
    const total = released.reduce((sum, r) => sum + r.amountMinor, 0n);
    return this.announce(tx, e, timezone, f, first, total);
  }

  /** F6: credited.v1 for money given back as ordinary credit (no invoice); credited never above the refund requested. */
  private async announce(
    tx: ReceivablesTx,
    e: BookingRefundEvent,
    timezone: string,
    f: RefundFacts,
    lot: CreditReservationRow,
    releasedMinor: bigint,
  ): Promise<Handled> {
    const credited = releasedMinor < f.refund ? releasedMinor : f.refund;
    await tx.outbox.append({
      type: BOOKING_REFUND_CREDITED,
      tenantId: e.tenantId,
      propertyId: e.propertyId,
      aggregateId: lot.lotId,
      payload: {
        bookingId: f.bookingId,
        accountId: lot.accountId,
        invoiceId: null,
        creditId: lot.lotId,
        origin: 'booking_refund',
        requestedMinor: f.refund.toString(),
        creditedMinor: credited.toString(),
        appliedMinor: '0',
        creditedOn: localDateInZone(this.d.clock.now(), timezone),
      } satisfies BookingRefundCreditedPayload,
    });
    return { outcome: 'released' };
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
        // I6 slice 8 fix F5 (arch M2): R13 is per invoice: a deposit_release lot already on it narrows the room.
        otherBookingLotsMinor: await otherBookingLotMinor(tx, invoice.id, 'deposit_release'),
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
