import { auditBy, must, systemRequest } from '@propsquare/application-kernel';
import {
  depositReleaseCredit,
  invoiceMachine,
  nextLedgerEntry,
  settlementOf,
  type InvoiceState,
} from '@propsquare/domain-receivables';
import { localDateInZone } from '@propsquare/shared-kernel';
import { BOOKING_REFUND_CREDITED, type BookingRefundCreditedPayload } from './events';
import { SYSTEM_GATEWAY_ACTOR } from './online-engine';
import type { GatewayMonitor, ReceivablesDeps, ReceivablesTx } from './ports';

/** Inbox consumer name (ADR-0006): stable, part of the dedupe key. */
export const DEPOSIT_RELEASE_CONSUMER = 'receivables.deposit-release';
/** The Bookings event this consumer reads (BKG-12, OQ-220). */
export const DEPOSIT_RELEASED_EVENT = 'bookings.deposit.released.v1';
/** NFR-13 (ids only): a deposit release Receivables cannot place (no booking invoice and no settlement to wait for). */
export const DEPOSIT_RELEASE_UNPLACED_ALERT = 'receivables_deposit_release_unplaced';

/**
 * `forfeited`: released 0, nothing to credit (recorded). `unplaced`: no invoice to credit, recorded and alerted. `not_creditable`
 * (arch M1): the invoice was found but nothing can be credited to it (cancelled, or a credit of 0), recorded and alerted.
 * `ignored`: a malformed payload (recorded).
 */
export type DepositReleaseOutcome = 'credited' | 'forfeited' | 'ignored' | 'duplicate' | 'unplaced' | 'not_creditable';

/** One relayed `bookings.deposit.released.v1`, its payload parsed leniently by the worker. */
export interface DepositReleasedEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: Record<string, unknown>;
}

/**
 * ADR-0006 (reordered delivery): the release arrived before Receivables settled the booking's confirmation (the charge is still
 * `awaiting`), so there is no booking invoice to credit yet. Thrown so the queue retries; nothing is written, no inbox row.
 */
export class DepositReleaseNotReady extends Error {}

const PAISE = /^(0|[1-9]\d{0,18})$/;
const paise = (v: unknown): bigint | null => (typeof v === 'string' && PAISE.test(v) ? BigInt(v) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

const need = <T>(v: T | undefined, what: string): T => {
  if (v === undefined) throw new Error(`the receivables unit of work has no ${what}`);
  return v;
};

interface Handled {
  readonly outcome: DepositReleaseOutcome;
  readonly alert?: string;
}

/**
 * I6 slice 8 fix F5 (arch M2, R13 per invoice): the original amount of the other booking lot of a booking invoice (its
 * `booking_refund` or its `deposit_release` lot, one of each at most per invoice), 0 when there is none. Read under the invoice
 * lock the caller holds.
 */
export async function otherBookingLotMinor(
  tx: ReceivablesTx,
  invoiceId: string,
  origin: 'booking_refund' | 'deposit_release',
): Promise<bigint> {
  const lookup = origin === 'booking_refund' ? tx.credit.bookingRefundLotOf : tx.credit.depositReleaseLotOf;
  if (!lookup) return 0n;
  const id = await lookup.call(tx.credit, invoiceId);
  if (id === null) return 0n;
  const lot = await tx.credit.getLot(id);
  return lot ? lot.originalMinor : 0n;
}

/**
 * I6 slice 8 (BKG-12, OQ-220, OQ-225 / owner ruling R13, OQ-210, OQ-262, BR-MNY-03, BR-MNY-04, ADR-0006, ADR-0015): Receivables'
 * consumer of `bookings.deposit.released.v1`, each event in one receivables transaction with its inbox row. The booking lock
 * (OQ-262) first, so the settlement of the booking is committed or not started; then, with the booking's invoice, under the
 * posting gate FOR SHARE, the account FOR UPDATE and the invoice FOR UPDATE:
 *
 * - the release becomes a `deposit_release` advance lot, at most the booking's deposit line (Receivables' charge snapshot), and one
 *   `deposit_released` ledger row naming the lot, the lot naming the invoice; no document number; the invoice is never cancelled;
 * - whatever the invoice still owes (an add-to-invoice booking not paid, a payment reversed) is settled from the lot first (one
 *   credit application, one `credit_applied` row, the invoice through its machine), so free credit is never more than the deposit
 *   the invoice received, net of reversals (R13): no credit is created from nothing;
 * - `receivables.booking-refund.credited.v1` (origin `deposit_release`) and an audit row (ids and paise only).
 *
 * One lot per booking invoice (migration 0109): a second release event is a no-op. A forfeiture (released 0) writes no money. No
 * invoice: a charge still `awaiting` is retried (DepositReleaseNotReady); otherwise the release is `unplaced` and alerted. An
 * invoice that cannot be credited (cancelled, or a credit of 0) is `not_creditable` and alerted (arch M1).
 */
export class DepositReleases {
  constructor(
    private readonly d: Pick<ReceivablesDeps, 'uow' | 'properties' | 'ids' | 'clock'>,
    private readonly monitor?: GatewayMonitor,
  ) {}

  async handle(e: DepositReleasedEvent): Promise<DepositReleaseOutcome> {
    if (e.propertyId === null) throw new Error(`bookings event ${e.eventId} has no property`);
    const propertyId = e.propertyId;
    const property = await this.d.properties.find(e.tenantId, propertyId);
    if (!property) throw new Error(`the property of bookings event ${e.eventId} is missing`);
    const bookingId = str(e.payload.bookingId);
    const depositId = str(e.payload.depositId);
    const release = paise(e.payload.releasedMinor);
    const held = paise(e.payload.heldMinor);
    const result = await this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(DEPOSIT_RELEASE_CONSUMER, e.eventId)) return { outcome: 'duplicate' } as Handled;
      const done = async (h: Handled): Promise<Handled> => {
        await tx.inbox.record(DEPOSIT_RELEASE_CONSUMER, e.eventId, e.tenantId);
        return h;
      };
      if (!bookingId || !depositId || release === null || held === null) return done({ outcome: 'ignored' });
      if (release === 0n) return done({ outcome: 'forfeited' });
      // OQ-262: the booking lock first, so the settlement is either committed or not started when the reads run.
      const charges = need(tx.bookingCharges, 'booking charges');
      await charges.lockBooking(bookingId);
      const liveOfBooking = need(tx.invoices.liveOfBooking, 'booking invoice lookup');
      const found = await liveOfBooking.call(tx.invoices, bookingId);
      const charge = await charges.get(bookingId);
      if (!found) {
        if (charge && charge.settlement === 'awaiting')
          throw new DepositReleaseNotReady(
            `deposit release for booking ${bookingId} arrived before its booking invoice was settled; retried`,
          );
        return done({ outcome: 'unplaced', alert: DEPOSIT_RELEASE_UNPLACED_ALERT });
      }
      // Arch m2 (R13): the cap is Receivables' own deposit line; without the charge snapshot the release is unplaced and alerted,
      // never capped by the event's held amount.
      if (!charge) return done({ outcome: 'unplaced', alert: DEPOSIT_RELEASE_UNPLACED_ALERT });
      const depositLine = charge.depositMinor;
      const outcome = await this.credit(tx, e, property.timezone, {
        bookingId,
        depositId,
        invoiceId: found.id,
        accountId: found.accountId,
        release,
        depositLine,
      });
      // Arch M1 (NFR-13): a release that cannot be credited is alerted, never dropped silently.
      return done(outcome === 'not_creditable' ? { outcome, alert: DEPOSIT_RELEASE_UNPLACED_ALERT } : { outcome });
    });
    if (result.alert && bookingId) this.monitor?.alert(result.alert, { tenantId: e.tenantId, propertyId, bookingId });
    return result.outcome;
  }

  private async credit(
    tx: ReceivablesTx,
    e: DepositReleasedEvent,
    timezone: string,
    f: {
      readonly bookingId: string;
      readonly depositId: string;
      readonly invoiceId: string;
      readonly accountId: string;
      readonly release: bigint;
      readonly depositLine: bigint;
    },
  ): Promise<DepositReleaseOutcome> {
    // ADR-0015: the posting gate, the account, then the invoice.
    await tx.settings.lockGateForShare();
    const account = await tx.accounts.get(f.accountId, { forUpdate: true });
    if (!account) throw new Error(`booking ${f.bookingId}: the account ${f.accountId} of its invoice is missing`);
    const invoice = await tx.invoices.get(f.invoiceId, { forUpdate: true });
    if (!invoice) throw new Error(`booking ${f.bookingId}: its invoice ${f.invoiceId} is missing`);
    const lotOf = need(tx.credit.depositReleaseLotOf, 'deposit release lot lookup');
    if ((await lotOf.call(tx.credit, invoice.id)) !== null) return 'duplicate';
    if (invoice.status === 'cancelled') return 'not_creditable';
    const line = f.depositLine < invoice.totalMinor ? f.depositLine : invoice.totalMinor;
    const c = must(
      depositReleaseCredit({
        releasedMinor: f.release,
        depositLineMinor: line,
        invoiceTotalMinor: invoice.totalMinor,
        invoicePaidMinor: invoice.amountPaidMinor,
        // F5 (arch M2): R13 is per invoice: a booking refund lot already on it narrows the room.
        otherBookingLotsMinor: await otherBookingLotMinor(tx, invoice.id, 'booking_refund'),
      }),
    );
    if (c.creditedMinor === 0n) return 'not_creditable';
    const today = localDateInZone(this.d.clock.now(), timezone);
    const meta = systemRequest(e.eventId);
    const lotId = this.d.ids.next();
    await tx.credit.insertLot({
      id: lotId,
      accountId: account.id,
      creditOn: today,
      originalMinor: c.creditedMinor,
      origin: 'deposit_release',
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
      entryType: 'deposit_released',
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
      if (!saved) throw new Error(`booking ${f.bookingId}: its invoice changed under the invoice lock`);
    }
    await tx.outbox.append({
      type: BOOKING_REFUND_CREDITED,
      tenantId: e.tenantId,
      propertyId: invoice.propertyId,
      aggregateId: lotId,
      payload: {
        bookingId: f.bookingId,
        accountId: account.id,
        invoiceId: invoice.id,
        creditId: lotId,
        origin: 'deposit_release',
        requestedMinor: f.release.toString(),
        creditedMinor: c.creditedMinor.toString(),
        appliedMinor: c.appliedMinor.toString(),
        creditedOn: today,
      } satisfies BookingRefundCreditedPayload,
    });
    await tx.audit.record({
      action: 'receivables.booking.deposit_release_credited',
      entityType: 'advance_credit',
      entityId: lotId,
      tenantId: e.tenantId,
      propertyId: invoice.propertyId,
      ...auditBy(SYSTEM_GATEWAY_ACTOR, meta),
      after: {
        bookingId: f.bookingId,
        depositId: f.depositId,
        invoiceId: invoice.id,
        requestedMinor: f.release.toString(),
        creditedMinor: c.creditedMinor.toString(),
        appliedMinor: c.appliedMinor.toString(),
      },
    });
    return 'credited';
  }
}
