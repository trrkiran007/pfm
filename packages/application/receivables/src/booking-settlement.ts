import { abort, auditBy, isContention, systemRequest, UseCaseAbort } from '@propsquare/application-kernel';
import { domainError, localDateInZone, type LocalDate } from '@propsquare/shared-kernel';
import { billingPeriodContaining, bookingInvoiceLines, nextRecurringDueDate } from '@propsquare/domain-receivables';
import { SYSTEM_GATEWAY_ACTOR } from './online-engine';
import type { ReceiptTokenIssuer } from './payments';
import { releaseBooking } from './booking-reservations';
import { postInvoices, type PostingContext } from './posting';
import type { BookingChargeRow, GatewayMonitor, ReceivablesDeps, ReceivablesTx, ReservationRelease } from './ports';

/** Inbox consumer name (ADR-0006): stable, part of the dedupe key. */
export const BOOKING_SETTLEMENT_CONSUMER = 'receivables.booking-settlement';
/** OQ-240 / NFR-13: a booking invoice that cannot be posted is alerted and recorded, never retried (ids and a code only). */
export const BOOKING_SETTLEMENT_REFUSED_ALERT = 'receivables_booking_settlement_refused';

/** The Bookings events this consumer reads (ADR-0006 step 5). */
export const BOOKING_SETTLEMENT_EVENTS = {
  confirmed: 'bookings.booking.confirmed.v1',
  approved: 'bookings.booking.approved.v1',
  unplaced: 'bookings.booking.payment-unplaced.v1',
  rejected: 'bookings.booking.rejected.v1',
  cancelled: 'bookings.booking.cancelled.v1',
  expired: 'bookings.booking.expired.v1',
} as const;

/** The charge facts a paid confirmation or approval carries (AMN-04, OQ-208), in bigint paise. */
export interface SettlementFacts {
  readonly bookingId: string;
  readonly accountId: string;
  readonly paymentOption: string;
  readonly chargeHeadId: string | null;
  readonly taxRateBp: number;
  readonly feeMinor: bigint;
  readonly taxMinor: bigint;
  readonly roundOffMinor: bigint;
  readonly depositMinor: bigint;
}

const PAISE = /^-?(0|[1-9]\d{0,18})$/;
const paise = (v: unknown): bigint | null => (typeof v === 'string' && PAISE.test(v) ? BigInt(v) : null);

/** AMN-04: the charge facts of a paid confirmation; null for a free booking (nothing to settle) or an incomplete payload. */
export function settlementFactsOf(payload: Record<string, unknown>): SettlementFacts | null {
  const fee = paise(payload.feeMinor);
  const tax = paise(payload.taxMinor);
  const roundOff = paise(payload.roundOffMinor);
  const deposit = paise(payload.depositMinor);
  const { bookingId, accountId, paymentOption, taxRateBp, chargeHeadId } = payload;
  if (fee === null || tax === null || roundOff === null || deposit === null) return null;
  if (typeof bookingId !== 'string' || typeof accountId !== 'string' || typeof paymentOption !== 'string') return null;
  if (typeof taxRateBp !== 'number') return null;
  return {
    bookingId,
    accountId,
    paymentOption,
    chargeHeadId: typeof chargeHeadId === 'string' ? chargeHeadId : null,
    taxRateBp,
    feeMinor: fee,
    taxMinor: tax,
    roundOffMinor: roundOff,
    depositMinor: deposit,
  };
}

/** One relayed Bookings event as the worker hands it over (payload parsed leniently by its contract schema). */
export interface BookingSettlementEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: Record<string, unknown>;
  /**
   * Fix F2 (R26, OQ-281): the envelope's occurredAt (ISO 8601). The add-to-invoice due date is reckoned from its property-local
   * day (the confirmation or approval day), never the consumer's run day; absent (an older caller) the consumer's clock is used.
   */
  readonly occurredAt?: string;
}

export type SettlementOutcome = 'invoiced' | 'released' | 'not_postable' | 'ignored' | 'duplicate';

const differs = (c: BookingChargeRow, f: SettlementFacts): boolean =>
  c.accountId !== f.accountId ||
  c.feeMinor !== f.feeMinor ||
  c.taxMinor !== f.taxMinor ||
  c.roundOffMinor !== f.roundOffMinor ||
  c.depositMinor !== f.depositMinor ||
  c.taxRateBp !== f.taxRateBp ||
  (c.feeMinor > 0n && c.chargeHeadId !== f.chargeHeadId);

/** Fix F2 (OQ-212): the statuses a cancellation releases from. */
const PRE_CONFIRMATION: ReadonlySet<string> = new Set(['held', 'pending_approval']);

const totalMismatch = () =>
  domainError('TOTAL_MISMATCH', 'The booking invoice total is not the snapshot total', [{ reason: 'total_mismatch' }]);

const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new Error(`the receivables unit of work has no ${what}`);
  return v;
};

/**
 * ADR-0006 step 5 (I6 slice 4; AMN-04, OQ-11, OQ-208, OQ-212, OQ-229, OQ-240, BR-MNY-05): Receivables' consumer of the Bookings
 * decisions. Each event in one receivables transaction with its inbox row.
 *
 * - `confirmed.v1` / `approved.v1` with charge facts: the booking invoice is posted from the snapshot Receivables kept with the
 *   order or the credit reservation (never repriced; the facts are cross-checked), under the snapshot's collecting entity, with
 *   its number taken in the posting transaction (ADR-0015 lock order: the gate, the account, the invoice, the series last), and
 *   settled from the booking's reserved lots first; then the booking's live reservations are released, so any surplus is
 *   ordinary credit. One non-cancelled booking invoice per booking (migration 0095): a redelivery is a no-op. A snapshot that
 *   cannot be posted (facts that differ, an entity without the registration a taxed line needs) is recorded `not_postable`,
 *   alerted, and never retried (OQ-240); the reservation stays for staff.
 * - `payment-unplaced.v1`: that payment's reservation is released (the money stays ordinary credit, BR-BKG-03).
 * - `rejected.v1` / `cancelled.v1`: every live reservation of the booking is released (OQ-212).
 * - `expired.v1`: only account-credit reservations are released (OQ-213); a payment's lot waits for the payment's own decision.
 */
export class BookingSettlement {
  constructor(
    private readonly d: ReceivablesDeps,
    _tokens: ReceiptTokenIssuer,
    private readonly monitor: GatewayMonitor,
  ) {}

  async handle(e: BookingSettlementEvent): Promise<SettlementOutcome> {
    if (e.propertyId === null) throw new Error(`bookings event ${e.eventId} has no property`);
    const propertyId = e.propertyId;
    const bookingId = typeof e.payload.bookingId === 'string' ? e.payload.bookingId : null;
    const scope = { tenantId: e.tenantId, propertyId, userId: null };
    const settles =
      e.eventType === BOOKING_SETTLEMENT_EVENTS.confirmed || e.eventType === BOOKING_SETTLEMENT_EVENTS.approved;
    const facts = settles ? settlementFactsOf(e.payload) : null;
    const property = await this.d.properties.find(e.tenantId, propertyId);
    if (!property) throw new Error(`the property of bookings event ${e.eventId} is missing`);
    const ctx: PostingContext = {
      tenantId: e.tenantId,
      propertyId,
      timezone: property.timezone,
      actor: SYSTEM_GATEWAY_ACTOR,
      meta: systemRequest(e.eventId),
      ids: this.d.ids,
      clock: this.d.clock,
    };
    const result = await this.d.uow.run(scope, async (tx) => {
      if (await tx.inbox.seen(BOOKING_SETTLEMENT_CONSUMER, e.eventId)) return { outcome: 'duplicate' as const };
      const done = async (outcome: SettlementOutcome, reason?: string) => {
        await tx.inbox.record(BOOKING_SETTLEMENT_CONSUMER, e.eventId, e.tenantId);
        return { outcome, reason };
      };
      if (!bookingId) return done('ignored');
      if (settles)
        return facts ? this.settle(tx, ctx, facts, done, this.referenceDay(e, ctx.timezone)) : done('ignored');
      const release = this.releaseFor(e);
      if (!release) return done('ignored');
      // Fix F3 (OQ-262): a booking closed before confirmation is marked closed under the booking lock, even with nothing
      // reserved yet, so a credit reservation that arrives later is refused (reserveCredit checks the marker under that lock).
      if (release.closes) {
        const charges = need(tx.bookingCharges, 'booking charges');
        await charges.lockBooking(bookingId);
        await charges.close(bookingId, release.closes);
      }
      const released = await releaseBooking(tx, bookingId, release.reason, release.filter);
      // Fix F10: a booking cancelled or rejected before settlement leaves no charge awaiting settlement once nothing of it stays
      // reserved. An expiry does not: a late capture may still confirm the booking (OQ-09) and settle from the charge.
      if (release.closes === 'cancelled' || release.closes === 'rejected')
        await this.releaseAwaitingCharge(tx, bookingId, release.closes);
      return done(released > 0 ? 'released' : 'ignored');
    });
    if (result.outcome === 'not_postable')
      this.monitor.alert(BOOKING_SETTLEMENT_REFUSED_ALERT, {
        tenantId: e.tenantId,
        propertyId,
        bookingId: bookingId ?? '',
        reason: result.reason ?? 'unknown',
      });
    return result.outcome;
  }

  /** Fix F2 (R26, OQ-281): the property-local day of the decision event; the consumer's clock only when the event has none. */
  private referenceDay(e: BookingSettlementEvent, timezone: string): LocalDate {
    const at = e.occurredAt ? new Date(e.occurredAt) : null;
    return localDateInZone(at && !Number.isNaN(at.getTime()) ? at : this.d.clock.now(), timezone);
  }

  /** Fix F10: the charge of a booking closed before settlement is marked released when no live reservation of it remains. */
  private async releaseAwaitingCharge(tx: ReceivablesTx, bookingId: string, reason: string): Promise<void> {
    const charges = need(tx.bookingCharges, 'booking charges');
    const charge = await charges.get(bookingId);
    if (!charge || charge.settlement !== 'awaiting') return;
    const live = tx.credit.liveReservationsOf ? await tx.credit.liveReservationsOf(bookingId) : [];
    if (live.length > 0) return;
    await charges.settle(bookingId, { settlement: 'released', reason, invoiceId: null });
  }

  private releaseFor(e: BookingSettlementEvent): {
    readonly reason: ReservationRelease;
    readonly filter: (r: { paymentId: string | null }) => boolean;
    readonly closes?: 'expired' | 'cancelled' | 'rejected';
  } | null {
    switch (e.eventType) {
      case BOOKING_SETTLEMENT_EVENTS.unplaced: {
        const paymentId = typeof e.payload.paymentId === 'string' ? e.payload.paymentId : null;
        return paymentId ? { reason: 'unplaced', filter: (r) => r.paymentId === paymentId } : null;
      }
      case BOOKING_SETTLEMENT_EVENTS.rejected:
        return { reason: 'rejected', filter: () => true, closes: 'rejected' };
      case BOOKING_SETTLEMENT_EVENTS.cancelled: {
        // Fix F2 (OQ-212): only a cancellation before confirmation releases; a confirmed (or later) booking's reservation
        // stays for confirmed.v1. A payload without previousStatus (written before the field) releases as before.
        const previous = e.payload.previousStatus;
        if (typeof previous === 'string' && !PRE_CONFIRMATION.has(previous)) return null;
        return { reason: 'cancelled', filter: () => true, closes: 'cancelled' };
      }
      case BOOKING_SETTLEMENT_EVENTS.expired:
        return { reason: 'expired', filter: (r) => r.paymentId === null, closes: 'expired' };
      default:
        return null;
    }
  }

  private async settle(
    tx: ReceivablesTx,
    ctx: PostingContext,
    f: SettlementFacts,
    done: (outcome: SettlementOutcome, reason?: string) => Promise<{ outcome: SettlementOutcome; reason?: string }>,
    referenceDay: LocalDate,
  ) {
    const charges = need(tx.bookingCharges, 'booking charges');
    const liveOfBooking = need(tx.invoices.liveOfBooking, 'booking invoice lookup');
    // I6 slice 5 fix F2 (OQ-262): the booking lock first (the refund consumer takes it too), so a refund never reads the invoice
    // and the charge half way through this settlement.
    await charges.lockBooking(f.bookingId);
    // ADR-0015 order: the gate (FOR SHARE), then the account FOR UPDATE, before the one-invoice-per-booking check, so two
    // deliveries of one confirmation run one after the other and the second finds the first's invoice.
    const gate = await tx.settings.lockGateForShare();
    await tx.accounts.get(f.accountId, { forUpdate: true });
    if (await liveOfBooking.call(tx.invoices, f.bookingId)) return done('duplicate');
    const charge = await charges.get(f.bookingId);
    const refuse = async (reason: string) => {
      if (charge) await charges.settle(f.bookingId, { settlement: 'not_postable', reason, invoiceId: null });
      await tx.audit.record({
        action: 'receivables.booking.settlement_refused',
        entityType: 'booking',
        entityId: f.bookingId,
        tenantId: ctx.tenantId,
        propertyId: ctx.propertyId,
        ...auditBy(ctx.actor, ctx.meta),
        after: { reason },
      });
      return done('not_postable', reason);
    };
    if (!charge) return refuse('no_snapshot');
    if (charge.settlement === 'invoiced') return done('duplicate');
    // Fix F1 (OQ-212, OQ-213): the reservation this booking was to be settled from was released (expired, cancelled, rejected,
    // reversed): it never posts from ordinary credit.
    if (charge.settlement === 'released') return refuse('reservation_released');
    if (differs(charge, f)) return refuse('snapshot_mismatch');
    // Fix F7: an internal invariant (ids only): every live reservation of the booking is on the charge's account.
    const reservedHere = tx.credit.liveReservationsOf ? await tx.credit.liveReservationsOf(f.bookingId) : [];
    const stray = reservedHere.find((r) => r.accountId !== charge.accountId);
    if (stray)
      throw new Error(
        `booking ${f.bookingId}: reservation ${stray.id} is on account ${stray.accountId}, not the charge account ${charge.accountId}`,
      );
    const lines = bookingInvoiceLines(charge);
    if (!lines.ok) return refuse('charge_invariant');
    const account = await tx.accounts.get(charge.accountId);
    if (!account) return refuse('no_account');
    // Fix F2 (R26, OQ-281): an add-to-invoice booking is due with the recurring invoice that follows its confirmation or
    // approval day: on the invoice day itself, that period's due date until the period's recurring run has started.
    let dueDate: LocalDate | undefined;
    if (f.paymentOption === 'add_to_invoice' && gate) {
      const period = billingPeriodContaining(referenceDay, gate.settings);
      const started =
        period.issueDate === referenceDay ? (await tx.runs.nonDiscardedRecurringFor(period.start)) !== null : true;
      dueDate = nextRecurringDueDate(referenceDay, gate.settings, started);
    }
    const party = account.unitId
      ? ({ kind: 'unit', id: account.unitId } as const)
      : ({ kind: 'member', id: account.memberId ?? '' } as const);
    let invoiceId: string;
    try {
      const posted = await tx.savepoint(async () => {
        const rows = await postInvoices(
          tx,
          ctx,
          [
            {
              party,
              lines: lines.value.lines,
              billTo: null,
              unitLabel: null,
              source: 'booking',
              bookingId: f.bookingId,
              roundOffEnabled: lines.value.roundOffEnabled,
              // I6 slice 6 (BKG-06, OQ-215): an add-to-invoice booking is billed unpaid, due with the next recurring invoice;
              // free credit is still applied as for any posted invoice (BR-BIL-05). Others: the posting day plus the offset.
              ...(dueDate ? { dueDate } : {}),
            },
          ],
          { entityId: charge.collectingEntityId },
        );
        // Fix F6: a total other than the snapshot's rolls the posting back and is a recorded refusal, never a retry.
        if (rows[0]?.invoice.totalMinor !== charge.totalMinor) abort(totalMismatch());
        return rows;
      });
      const invoice = posted[0]?.invoice;
      if (!invoice || invoice.totalMinor !== charge.totalMinor) return refuse('total_mismatch');
      invoiceId = invoice.id;
    } catch (error) {
      // OQ-240: a deterministic refusal (no registration for a taxed line, an amount out of range, a missing entity) is an
      // explicit, alerted outcome; contention is retried by the queue.
      if (error instanceof UseCaseAbort && !isContention(error.error)) return refuse(error.error.code.toLowerCase());
      throw error;
    }
    await releaseBooking(tx, f.bookingId, 'settled', () => true);
    await charges.settle(f.bookingId, { settlement: 'invoiced', reason: null, invoiceId });
    return done('invoiced');
  }
}

export { releaseBooking } from './booking-reservations';
