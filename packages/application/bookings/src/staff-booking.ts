import {
  abortable,
  httpStatusFor,
  isContention,
  systemRequest,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  BookingErrorCodes,
  decidePaymentArrival,
  REFUSED_HOLD_REASON,
  releaseRefusedHold,
  type ArrivalDecision,
  type Booking,
  type UnplacedOutcome,
} from '@propsquare/domain-bookings';
import { domainError, err, ok, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';
import type { BookingEntered } from './access';
import { bookingAudit } from './booking-audit';
import { toBookingDto, type BookingDto } from './dto';
import { BookingEvents, lifecyclePayload } from './events';
import { applyArrival, lateSlotOf } from './payment-saga';
import type { BookingCheckout, BookingPaymentRow, BookingsDeps, BookingsTx, StaffOfflineDetails } from './ports';

/** I6 slice 6 (BKG-06): a booking response of a staff offline or add-to-invoice hold, which goes on to Receivables. */
export const isStaffSettled = (b: BookingDto): boolean =>
  b.createdByKind === 'staff' && (b.paymentOption === 'offline' || b.paymentOption === 'add_to_invoice');

/**
 * Fix F1 / F6 (OQ-283, ADR-0007): a staff booking refused after its hold stores its refusal under the Idempotency-Key, so a replay
 * answers the same refusal (code, message, details: ids and codes only) and never reaches Receivables again.
 */
export interface StoredStaffRefusal {
  readonly refusal: { readonly code: string; readonly message: string; readonly details: Record<string, unknown>[] };
}
export const isStoredStaffRefusal = (v: unknown): v is StoredStaffRefusal =>
  typeof v === 'object' && v !== null && 'refusal' in v && typeof (v as StoredStaffRefusal).refusal?.code === 'string';
export const storedRefusalError = (v: StoredStaffRefusal): DomainError =>
  domainError(v.refusal.code, v.refusal.message, v.refusal.details);

/** The decision a staff booking's settlement reached, read or written in one bookings transaction. */
interface Decided {
  readonly booking: Booking;
  readonly row: BookingPaymentRow | null;
  /** The answer when the decision placed nothing (an unplaced payment, or an add-to-invoice charge on a lapsed hold). */
  readonly refusal?: DomainError;
}

/** The parts of the create request a staff settlement needs (the same body on a replay, ADR-0007). */
interface StaffRequest {
  readonly offline?: (StaffOfflineDetails & { readonly amountMinor: bigint }) | null;
  readonly idempotency: { readonly key: string; readonly requestHash: string };
}

/** What Receivables recorded for an offline booking payment (ids only), carried into the stored answer. */
interface Money {
  readonly paymentId: string;
  readonly receiptId: string;
  readonly accountId: string;
  readonly amountMinor: bigint;
  readonly duplicateReference?: readonly string[];
}

const EXPIRED_OUTCOMES: ReadonlySet<string> = new Set([
  'hold_expired',
  'slot_taken',
  'capacity_full',
  'start_passed',
  'booking_closed',
]);
/** The states of a booking someone closed (staff, the property or an approver) rather than let lapse. */
const CLOSED_BY_DECISION: ReadonlySet<string> = new Set(['cancelled', 'rejected']);

/** OQ-283: a refusal answered after the hold names the booking (the first detail carries its id). */
function withBookingId(e: DomainError, bookingId: string): DomainError {
  const details = (e.details ?? []).length > 0 ? [...(e.details ?? [])] : [{}];
  details[0] = { ...details[0], bookingId };
  return domainError(e.code, e.message, details);
}

/**
 * BKG-06 / BR-BKG-03 / OQ-216: the answer of a staff booking whose money or charge the decision did not place: 409 HOLD_EXPIRED
 * when the hold or its slot is gone, 409 INVALID_STATE otherwise, with the reason, the booking and (for an offline payment) the
 * payment whose money stays account credit (released through `payment-unplaced.v1`, OQ-212). Fix F12 (contract-tester m6): a
 * booking someone cancelled or rejected before the decision is 409 INVALID_STATE `booking_closed` saying so (nothing expired).
 */
function staffRefusal(reason: string, paymentId: string | null, bookingId: string, status: string): DomainError {
  const kept = paymentId ? '; the payment is kept as account credit' : '';
  if (reason === 'booking_closed' && CLOSED_BY_DECISION.has(status))
    return domainError(BookingErrorCodes.INVALID_STATE, `This booking was cancelled before it was settled${kept}`, [
      { reason, ...(paymentId ? { paymentId } : {}), bookingId },
    ]);
  const expired = EXPIRED_OUTCOMES.has(reason);
  return domainError(
    expired ? BookingErrorCodes.HOLD_EXPIRED : BookingErrorCodes.INVALID_STATE,
    expired ? `The hold on this slot has expired; quote again${kept}` : `This booking cannot be settled now${kept}`,
    [{ reason, ...(paymentId ? { paymentId } : {}), bookingId }],
  );
}

/** Fix F12: Receivables' `booking_closed` (its closure marker) is answered as the booking now stands. */
function receivablesRefusal(e: DomainError, bookingId: string, status: string | null): DomainError {
  const first = (e.details ?? [])[0] as { reason?: unknown } | undefined;
  if (first?.reason === 'booking_closed' && status !== null)
    return staffRefusal('booking_closed', null, bookingId, status);
  return withBookingId(e, bookingId);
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
 * approval amenity (the I3 staff rule, R27); anything else is recorded unplaced with `payment-unplaced.v1`, so Receivables
 * releases the money as ordinary credit, and the staff member is answered 409 with the payment id. If this process stops after
 * Receivables' commit, the Bookings payment consumer decides the same payment from `payment.succeeded.v1` (one row per payment).
 *
 * Add to invoice: Receivables keeps the charge snapshot and names the account (no money); the decision confirms only a live hold
 * and `confirmed.v1` (or the approval later) lets Receivables post the booking invoice unpaid, due on the next recurring due date
 * (OQ-215, R26).
 *
 * Fix F1 (OQ-283, R28): a refusal of Receivables after the hold (the entity changed, billing disabled, a payment that now needs
 * approval, a charge that could not be posted, the booking closed, any other refusal; never storage contention) and the
 * add-to-invoice decision's refusal release the hold at once in a bookings transaction: the system cancels it (refund 0,
 * `cancelled.v1` with systemReason `settlement_refused` and previousStatus held, so Receivables closes the booking) and the refusal
 * is answered with the booking id.
 *
 * Fix F6 (ADR-0007): the transaction that decides also writes the final answer under the key (the 201 body with its payment
 * references, or the refusal), so a replay answers the first result. A replay of a key that still holds the hold's body (a crash
 * after the hold, or a concurrent request with the same key) resumes here for the same booking; a booking the payment consumer
 * already decided is answered as decided and stored.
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
    return this.commands().offlinePlan({
      tenantId: scope.tenantId,
      propertyId,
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
    // Fix OQ-346 (ADR-0007): the decisions are read before the booking. Each statement reads what was committed when it began
    // (READ COMMITTED) and a decision commits its row with the booking's new state, so a decision seen here is always matched by
    // the booking it produced. Read the other way round, a racing replay deciding between the two reads left a `held` booking
    // beside its decision, answered 201 held and stored that over the confirmed answer.
    const current = await this.d.uow.run(uowScope, async (tx) => {
      const rows = await tx.payments.ofBooking(bookingId);
      const b = await tx.bookings.get(bookingId);
      return b ? { booking: b, rows } : null;
    });
    if (!current) throw new Error(`staff booking ${bookingId} was not found after its hold`);
    const b = current.booking;
    // Decided already (by the payment consumer after a crash, or by a racing request with the same key): answered as it stands.
    if (current.rows.some((r) => r.outcome !== 'unplaced'))
      return this.finish(actor, scope, propertyId, b, input, answer);
    const unplaced = current.rows.find((r) => r.outcome === 'unplaced');
    if (unplaced)
      return this.storeRefusal(
        actor,
        scope,
        propertyId,
        input,
        staffRefusal(unplaced.reason ?? 'booking_closed', unplaced.paymentId, b.id, b.status),
      );
    if ((b.status !== 'held' && b.status !== 'expired') || !b.charge)
      return this.finish(actor, scope, propertyId, b, input, answer);
    const party = b.unitId ? ({ kind: 'unit', id: b.unitId } as const) : ({ kind: 'member', id: b.memberId } as const);
    const decided =
      b.paymentOption === 'offline'
        ? await this.offline(actor, scope, propertyId, b, party, input, meta, answer)
        : await this.toInvoice(actor, scope, propertyId, b, party, input, meta, answer);
    if (!decided.ok) {
      // A2: storage contention decided nothing; the hold stays and the caller may retry the same key.
      if (isContention(decided.error)) return decided;
      return this.refuse(actor, scope, propertyId, b.id, input, decided.error);
    }
    return decided.value;
  }

  private async offline(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    b: Booking,
    party: { readonly kind: 'unit' | 'member'; readonly id: string },
    input: StaffRequest,
    meta: RequestMeta,
    answer: { readonly status: number; readonly replayed: boolean },
  ): Promise<Result<Result<IdempotentResponse<BookingDto>, DomainError>, DomainError>> {
    const offline = input.offline;
    if (!offline) throw new Error(`staff offline booking ${b.id} resumed without its offline details`);
    const charge = b.charge!;
    const recorded = await this.commands().recordOffline({
      tenantId: scope.tenantId,
      propertyId,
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
    const money: Money = recorded.value;
    return this.decide(actor, scope, propertyId, b.id, input, answer, money, async (tx, locked, now) => {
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
        by: { actor, meta },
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
    input: StaffRequest,
    meta: RequestMeta,
    answer: { readonly status: number; readonly replayed: boolean },
  ): Promise<Result<Result<IdempotentResponse<BookingDto>, DomainError>, DomainError>> {
    const kept = await this.commands().chargeToInvoice({
      tenantId: scope.tenantId,
      propertyId,
      bookingId: b.id,
      party,
      charge: b.charge!,
      actor,
      meta,
    });
    if (!kept.ok) return kept;
    const accountId = kept.value.accountId;
    return this.decide(actor, scope, propertyId, b.id, input, answer, null, async (tx, locked, now) => {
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
      // OQ-215: nothing was paid, so a charge that does not confirm writes no decision; R28: the hold is released at once.
      if (decision.kind !== 'confirm') {
        const reason = decision.kind === 'refused' ? decision.reason : (decision.outcome as UnplacedOutcome);
        const status = locked?.status ?? b.status;
        const released = locked ? await this.releaseInTx(tx, locked, now) : null;
        return { booking: released ?? locked ?? b, row: null, refusal: staffRefusal(reason, null, b.id, status) };
      }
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
        by: { actor, meta },
      });
      return { booking: decision.booking, row };
    });
  }

  /**
   * ADR-0006 / I6 plan "the race": the amenity row lock first, the clock read under it, then the booking row lock; then (fix F6)
   * the final answer written under the key in the same transaction: the 201 body with the payment references known here (the
   * offline payment and its receipt; the invoice is posted later by Receivables), or the refusal.
   */
  private decide(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    bookingId: string,
    input: StaffRequest,
    answer: { readonly status: number; readonly replayed: boolean },
    money: Money | null,
    body: (tx: BookingsTx, locked: Booking | null, now: Date) => Promise<Decided>,
  ): Promise<Result<Result<IdempotentResponse<BookingDto>, DomainError>, DomainError>> {
    return abortable(async () =>
      ok(
        await this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const first = await tx.bookings.get(bookingId);
          if (first) await tx.amenities.get(first.amenityId, { forUpdate: true });
          const now = this.d.clock.now();
          const locked = await tx.bookings.get(bookingId, { forUpdate: true });
          const decided = await body(tx, locked, now);
          const refusal =
            decided.refusal ??
            (decided.row && decided.row.outcome === 'unplaced'
              ? staffRefusal(
                  decided.row.reason ?? 'booking_closed',
                  decided.row.paymentId,
                  bookingId,
                  locked?.status ?? decided.booking.status,
                )
              : null);
          if (refusal) {
            await this.complete(tx, actor, scope, input, now, httpStatusFor(refusal.code), storedOf(refusal));
            return err(refusal);
          }
          const dto: BookingDto = {
            // OQ-219: a staff answer shows the defaulter override reason.
            ...toBookingDto(decided.booking, { staff: true }),
            ...(money && money.duplicateReference && money.duplicateReference.length > 0
              ? { duplicateReference: { paymentIds: [...money.duplicateReference] } }
              : {}),
            paymentRefs: {
              offlinePaymentId: money?.paymentId ?? null,
              receiptId: money?.receiptId ?? null,
              invoiceId: null,
            },
          };
          await this.complete(tx, actor, scope, input, now, answer.status, dto);
          return ok({ status: answer.status, body: dto, replayed: answer.replayed });
        }),
      ),
    );
  }

  /**
   * Fix F1 (OQ-283, R28): Receivables refused after the hold. In one bookings transaction (the amenity lock, the clock, the
   * booking lock) a booking still held is cancelled by the system with a refund of 0 and the refusal is stored under the key; the
   * refusal is answered with the booking id.
   */
  private async refuse(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    bookingId: string,
    input: StaffRequest,
    error: DomainError,
  ): Promise<Result<IdempotentResponse<BookingDto>, DomainError>> {
    const answered = await this.d.uow.run(
      { tenantId: scope.tenantId, propertyId, userId: actor.userId },
      async (tx) => {
        const first = await tx.bookings.get(bookingId);
        if (first) await tx.amenities.get(first.amenityId, { forUpdate: true });
        const now = this.d.clock.now();
        const locked = await tx.bookings.get(bookingId, { forUpdate: true });
        const refusal = receivablesRefusal(error, bookingId, locked?.status ?? null);
        if (locked) await this.releaseInTx(tx, locked, now);
        await this.complete(tx, actor, scope, input, now, httpStatusFor(refusal.code), storedOf(refusal));
        return refusal;
      },
    );
    return err(answered);
  }

  /** OQ-283 / R28: a booking still held is cancelled by the system (refund 0, settlement_refused); else nothing moves. */
  private async releaseInTx(tx: BookingsTx, locked: Booking, now: Date): Promise<Booking | null> {
    const next = releaseRefusedHold(locked);
    if (!next) return null;
    if (!(await tx.bookings.update(next, locked.version, now)))
      throw new Error(`booking ${next.id} changed under its row lock`);
    await tx.bookings.voidReminders(next.id, now);
    await tx.audit.record({
      action: 'bookings.booking.cancelled',
      entityType: 'booking',
      entityId: next.id,
      tenantId: next.tenantId,
      propertyId: next.propertyId,
      actorUserId: null,
      actorKind: 'system',
      meta: systemRequest(this.d.ids.next()),
      before: bookingAudit(locked),
      after: { ...bookingAudit(next), systemReason: REFUSED_HOLD_REASON },
    });
    await tx.outbox.append({
      type: BookingEvents.cancelled,
      tenantId: next.tenantId,
      propertyId: next.propertyId,
      aggregateId: next.id,
      // OQ-212: previousStatus held, so Receivables closes the booking (and releases anything kept for it).
      payload: { ...lifecyclePayload(next), systemReason: REFUSED_HOLD_REASON, previousStatus: locked.status },
    });
    return next;
  }

  /** A refusal read back from the booking's decisions (an unplaced payment), stored under the key as the final answer. */
  private async storeRefusal(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    input: StaffRequest,
    refusal: DomainError,
  ): Promise<Result<IdempotentResponse<BookingDto>, DomainError>> {
    await this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, (tx) =>
      this.complete(tx, actor, scope, input, this.d.clock.now(), httpStatusFor(refusal.code), storedOf(refusal)),
    );
    return err(refusal);
  }

  /**
   * A booking decided before this request reached its decision (the payment consumer after a crash, a racing request with the
   * same key, or a booking already closed): answered as it stands, with Receivables' references read outside any bookings
   * transaction, and stored under the key so later replays answer the same.
   */
  private async finish(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    b: Booking,
    input: StaffRequest,
    answer: { readonly status: number; readonly replayed: boolean },
  ): Promise<Result<IdempotentResponse<BookingDto>, DomainError>> {
    const dto = await this.withRefs(scope, propertyId, b);
    await this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, (tx) =>
      this.complete(tx, actor, scope, input, this.d.clock.now(), answer.status, dto),
    );
    return ok({ ...answer, body: dto });
  }

  /** ADR-0007 / fix F6: the key's row takes the final answer (the hold's body is replaced; the claim and hash stand). */
  private complete(
    tx: BookingsTx,
    actor: Actor,
    scope: BookingEntered,
    input: StaffRequest,
    now: Date,
    status: number,
    body: unknown,
  ): Promise<void> {
    return tx.idempotency.complete(
      {
        key: input.idempotency.key,
        tenantId: scope.tenantId,
        actorId: actor.userId,
        requestHash: input.idempotency.requestHash,
        now,
      },
      { status, body },
    );
  }

  private commands(): BookingCheckout {
    if (!this.d.checkout) throw new Error('the booking checkout command is not bound');
    return this.d.checkout;
  }

  private async withRefs(scope: BookingEntered, propertyId: string, b: Booking): Promise<BookingDto> {
    const dto = toBookingDto(b, { staff: true });
    const refsOf = this.d.checkout?.paymentRefs?.bind(this.d.checkout);
    if (!refsOf || dto.paymentOption == null) return dto;
    const refs = await refsOf({ tenantId: scope.tenantId, propertyId, bookingIds: [b.id] });
    return { ...dto, paymentRefs: refs.get(b.id) ?? { offlinePaymentId: null, receiptId: null, invoiceId: null } };
  }
}

const storedOf = (e: DomainError): StoredStaffRefusal => ({
  refusal: { code: e.code, message: e.message, details: [...((e.details ?? []) as Record<string, unknown>[])] },
});
