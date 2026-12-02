import { abort, abortable, type IdempotentResponse, type RequestMeta } from '@propsquare/application-kernel';
import {
  BookingErrorCodes,
  decidePaymentArrival,
  type ArrivalDecision,
  type Booking,
  type UnplacedOutcome,
} from '@propsquare/domain-bookings';
import { domainError, err, ok, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { BookingEntered } from './access';
import { toBookingDto, type BookingDto } from './dto';
import { applyArrival, lateSlotOf } from './payment-saga';
import type { BookingCheckout, BookingPaymentRow, BookingsDeps, BookingsTx, StaffOfflineDetails } from './ports';

/** I6 slice 6 (BKG-06): a booking response of a staff offline or add-to-invoice hold, which goes on to Receivables. */
export const isStaffSettled = (b: BookingDto): boolean =>
  b.createdByKind === 'staff' && (b.paymentOption === 'offline' || b.paymentOption === 'add_to_invoice');

/** The decision a staff booking's settlement reached, read or written in one bookings transaction. */
interface Decided {
  readonly booking: Booking;
  readonly row: BookingPaymentRow | null;
}

/** The parts of the create request a staff settlement needs (the same body on a replay, ADR-0007). */
interface StaffRequest {
  readonly offline?: (StaffOfflineDetails & { readonly amountMinor: bigint }) | null;
}

const EXPIRED_OUTCOMES: ReadonlySet<string> = new Set([
  'hold_expired',
  'slot_taken',
  'capacity_full',
  'start_passed',
  'booking_closed',
]);

/**
 * BKG-06 / BR-BKG-03 / OQ-216: the answer of a staff booking whose money or charge the decision did not place: 409 HOLD_EXPIRED
 * when the hold or its slot is gone, 409 INVALID_STATE otherwise, with the reason and (for an offline payment) the payment whose
 * money stays account credit (released through `payment-unplaced.v1`, OQ-212).
 */
function staffRefusal(reason: string, paymentId: string | null): DomainError {
  const expired = EXPIRED_OUTCOMES.has(reason);
  return domainError(
    expired ? BookingErrorCodes.HOLD_EXPIRED : BookingErrorCodes.INVALID_STATE,
    expired ? 'The hold on this slot has expired; quote again' : 'This booking cannot be settled now',
    [{ reason, ...(paymentId ? { paymentId } : {}) }],
  );
}

/**
 * I6 slice 6 (BKG-06, OQ-214, OQ-215, OQ-216, OQ-259, ADR-0005, ADR-0006, ADR-0007): staff booking on behalf of a member with an
 * offline payment or the fee added to the next invoice. The booking transaction has already held the slot (I3 insert order) and
 * stored the hold under the Idempotency-Key; this goes on, outside every bookings transaction, to Receivables' published command,
 * then decides in one bookings transaction (the amenity lock, the clock, the booking lock, the decision table, one
 * `booking_payment` row), exactly as a payment or a credit reservation does. No transaction writes two schemas.
 *
 * Offline: Receivables records the payment (`success`, the receipt numbered, the whole amount reserved for the booking); the
 * decision confirms a live hold (or a lapsed one whose slot is still free, BR-BKG-03), or moves it to pending approval on an
 * approval amenity (the I3 staff rule); anything else is recorded unplaced with `payment-unplaced.v1`, so Receivables releases
 * the money as ordinary credit, and the staff member is answered 409 with the payment id. If this process stops after
 * Receivables' commit, the Bookings payment consumer decides the same payment from `payment.succeeded.v1` (one row per payment).
 *
 * Add to invoice: Receivables keeps the charge snapshot and names the account (no money); the decision confirms only a live hold
 * (409 HOLD_EXPIRED otherwise, nothing written) and `confirmed.v1` (or the approval later) lets Receivables post the booking
 * invoice unpaid, due on the next recurring due date (OQ-215).
 *
 * A replay of the key resumes here for the same booking: a booking already decided answers as it stands now.
 */
export class StaffBookingSettlement {
  constructor(private readonly d: BookingsDeps) {}

  /** OQ-214: before any hold, Receivables' offline plan for the snapshot total (refusals pass on; nothing is written). */
  async plan(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    totalMinor: bigint,
    offline: StaffOfflineDetails,
  ): Promise<Result<true, DomainError>> {
    const planOf = this.commands().offlinePlan;
    if (!planOf) throw new Error('the offline booking plan is not bound');
    return planOf({
      tenantId: scope.tenantId,
      propertyId,
      timezone: scope.timezone,
      amountMinor: totalMinor,
      offline: {
        mode: offline.mode,
        receivedOn: offline.receivedOn,
        reference: offline.reference,
        bankName: offline.bankName,
      },
      actor,
    });
  }

  async settle(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    bookingId: string,
    input: StaffRequest,
    meta: RequestMeta,
    answer: { readonly status: number; readonly replayed: boolean },
  ): Promise<Result<IdempotentResponse<BookingDto>, DomainError>> {
    const uowScope = { tenantId: scope.tenantId, propertyId, userId: actor.userId };
    const current = await this.d.uow.run(uowScope, async (tx) => {
      const b = await tx.bookings.get(bookingId);
      return b ? { booking: b, rows: await tx.payments.ofBooking(b.id) } : null;
    });
    if (!current) throw new Error(`staff booking ${bookingId} was not found after its hold`);
    const respond = async (b: Booking) => ok({ ...answer, body: await this.withRefs(scope, propertyId, b) });
    const placed = current.rows.find((r) => r.outcome !== 'unplaced');
    if (placed) return respond(current.booking);
    const unplaced = current.rows.find((r) => r.outcome === 'unplaced');
    if (unplaced) return err(staffRefusal(unplaced.reason ?? 'booking_closed', unplaced.paymentId));
    const b = current.booking;
    if ((b.status !== 'held' && b.status !== 'expired') || !b.charge) return respond(b);
    const party = b.unitId ? ({ kind: 'unit', id: b.unitId } as const) : ({ kind: 'member', id: b.memberId } as const);
    const decided =
      b.paymentOption === 'offline'
        ? await this.offline(actor, scope, propertyId, b, party, input, meta)
        : await this.toInvoice(actor, scope, propertyId, b, party, meta);
    if (!decided.ok) return decided;
    const row = decided.value.row;
    if (row && row.outcome === 'unplaced') return err(staffRefusal(row.reason ?? 'booking_closed', row.paymentId));
    return respond(decided.value.booking);
  }

  private async offline(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    b: Booking,
    party: { readonly kind: 'unit' | 'member'; readonly id: string },
    input: StaffRequest,
    meta: RequestMeta,
  ): Promise<Result<Decided, DomainError>> {
    const record = this.commands().recordOffline;
    if (!record) throw new Error('the offline booking payment command is not bound');
    const offline = input.offline;
    if (!offline) throw new Error(`staff offline booking ${b.id} resumed without its offline details`);
    const charge = b.charge!;
    const recorded = await record({
      tenantId: scope.tenantId,
      propertyId,
      timezone: scope.timezone,
      bookingId: b.id,
      party,
      amountMinor: charge.totalMinor,
      charge,
      offline: {
        mode: offline.mode,
        receivedOn: offline.receivedOn,
        reference: offline.reference,
        bankName: offline.bankName,
      },
      actor,
      meta,
    });
    if (!recorded.ok) return recorded;
    const money = recorded.value;
    return this.decide(actor, scope, propertyId, b.id, async (tx, locked, now) => {
      // The Bookings payment consumer may have decided this payment first (it reads the same succeeded event).
      const seen = await tx.payments.forPayment(money.paymentId);
      if (seen) return { booking: locked ?? b, row: seen };
      const alreadyPaid = locked
        ? (await tx.payments.ofBooking(locked.id)).some((r) => r.outcome !== 'unplaced')
        : false;
      const live = locked?.status === 'held' && locked.holdExpiresAt !== null && locked.holdExpiresAt > now;
      const slot = locked && !live ? await lateSlotOf(tx, locked, now) : 'free';
      const decision = decidePaymentArrival({
        booking: locked,
        payment: { amountMinor: money.amountMinor, realisation: 'final', captureReview: false },
        alreadyPaid,
        slot,
        now,
        source: 'offline',
      });
      if (decision.kind === 'refused') throw new Error(`offline payment ${money.paymentId} met a credit-only refusal`);
      const row = await applyArrival(tx, this.d, decision, {
        tenantId: scope.tenantId,
        propertyId,
        before: locked,
        bookingId: b.id,
        accountId: money.accountId,
        amountMinor: money.amountMinor,
        paymentId: money.paymentId,
        reservationId: null,
        source: 'offline',
        now,
      });
      return { booking: decision.kind === 'confirm' ? decision.booking : (locked ?? b), row };
    });
  }

  private async toInvoice(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    b: Booking,
    party: { readonly kind: 'unit' | 'member'; readonly id: string },
    meta: RequestMeta,
  ): Promise<Result<Decided, DomainError>> {
    const charge = this.commands().chargeToInvoice;
    if (!charge) throw new Error('the add-to-invoice booking command is not bound');
    const kept = await charge({
      tenantId: scope.tenantId,
      propertyId,
      timezone: scope.timezone,
      bookingId: b.id,
      party,
      charge: b.charge!,
      actor,
      meta,
    });
    if (!kept.ok) return kept;
    const accountId = kept.value.accountId;
    return this.decide(actor, scope, propertyId, b.id, async (tx, locked, now) => {
      const rows = locked ? await tx.payments.ofBooking(locked.id) : [];
      const placed = rows.find((r) => r.outcome !== 'unplaced');
      if (placed && locked) return { booking: locked, row: placed };
      const decision: ArrivalDecision = decidePaymentArrival({
        booking: locked,
        payment: { amountMinor: b.charge!.totalMinor, realisation: 'final', captureReview: false },
        alreadyPaid: false,
        slot: 'free',
        now,
        source: 'add_to_invoice',
      });
      // OQ-215: nothing was paid, so a charge that does not confirm writes nothing (the hold expires as any hold).
      if (decision.kind !== 'confirm')
        abort(
          staffRefusal(decision.kind === 'refused' ? decision.reason : (decision.outcome as UnplacedOutcome), null),
        );
      const row = await applyArrival(tx, this.d, decision, {
        tenantId: scope.tenantId,
        propertyId,
        before: locked,
        bookingId: b.id,
        accountId,
        amountMinor: b.charge!.totalMinor,
        paymentId: null,
        reservationId: null,
        source: 'add_to_invoice',
        now,
      });
      return { booking: decision.booking, row };
    });
  }

  /** ADR-0006 / I6 plan "the race": the amenity row lock first, the clock read under it, then the booking row lock. */
  private decide(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    bookingId: string,
    body: (tx: BookingsTx, locked: Booking | null, now: Date) => Promise<Decided>,
  ): Promise<Result<Decided, DomainError>> {
    return abortable(async () =>
      ok(
        await this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const first = await tx.bookings.get(bookingId);
          if (first) await tx.amenities.get(first.amenityId, { forUpdate: true });
          const now = this.d.clock.now();
          const locked = await tx.bookings.get(bookingId, { forUpdate: true });
          return body(tx, locked, now);
        }),
      ),
    );
  }

  private commands(): BookingCheckout {
    if (!this.d.checkout) throw new Error('the booking checkout command is not bound');
    return this.d.checkout;
  }

  private async withRefs(scope: BookingEntered, propertyId: string, b: Booking): Promise<BookingDto> {
    const dto = toBookingDto(b);
    const refsOf = this.d.checkout?.paymentRefs?.bind(this.d.checkout);
    if (!refsOf || dto.paymentOption == null) return dto;
    const refs = await refsOf({ tenantId: scope.tenantId, propertyId, bookingIds: [b.id] });
    return { ...dto, paymentRefs: refs.get(b.id) ?? { offlinePaymentId: null, receiptId: null, invoiceId: null } };
  }
}
