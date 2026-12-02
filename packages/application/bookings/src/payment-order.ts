import {
  abortable,
  appError,
  AppErrorCodes,
  idempotentWrite,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  BookingErrorCodes,
  creditPayableHold,
  decidePaymentArrival,
  holdSecondsLeft,
  orderableHold,
  switchPaymentOption,
  type ArrivalDecision,
  type SwitchableOption,
} from '@propsquare/domain-bookings';
import { abort, auditBy, must } from '@propsquare/application-kernel';
import { domainError, err, ok, type Actor } from '@propsquare/shared-kernel';
import { enterBooking, notFoundAudited } from './access';
import { bookingAudit } from './booking-service';
import { toBookingDto, type BookingDto } from './dto';
import { applyArrival, lateSlotOf } from './payment-saga';
import type { BookingCheckoutOrder, BookingsDeps, CheckoutMethod, R } from './ports';

/**
 * I6 slice 3 (BKG-04, PAY-01, OQ-218): the payment order of a held booking as the API returns it, and as an idempotent replay
 * stores it (plain JSON: money as integer paise strings, instants as ISO strings). Hosted checkout data only (BR-PAY-09).
 */
export interface BookingPaymentOrderDto {
  readonly bookingId: string;
  /** Receivables' payment of the order; the checkout return page reads it at `GET /me/payments/{paymentId}` (OQ-183). */
  readonly paymentId: string;
  readonly state: string;
  readonly amountMinor: string;
  readonly currency: 'INR';
  readonly checkout: { readonly provider: 'razorpay'; readonly keyId: string; readonly orderId: string };
  readonly holdExpiresAt: string;
  /**
   * OQ-218 (fix F3): the client closes hosted checkout after this many seconds: the hold remaining when this answer was given
   * (a replay re-derives it), never below 0. At 0 the client must not open checkout.
   */
  readonly checkoutTimeoutSeconds: number;
  /**
   * Fix F6 (PAY-09, OQ-08, R17): present only when the payer bears a convenience fee: the fee as its own line, the order amount
   * at the gateway (the booking total plus the fee) and the checkout restriction to the method. Absent otherwise.
   */
  readonly convenienceFee?: { readonly method: CheckoutMethod | null; readonly amountMinor: string };
  readonly orderAmountMinor?: string;
  readonly checkoutRestriction?: { readonly method: CheckoutMethod };
}

/** Fix F6 (R17): what the consumer chose at checkout: the method and the fee the quote showed for it. */
export interface BookingOrderInput {
  readonly method: string | null;
  readonly convenienceFeeMinor: bigint | null;
}

/** R17 / C1: the optional fee fields of an order with a payer-borne fee; none otherwise. */
function feeFields(
  o: BookingCheckoutOrder,
): Pick<BookingPaymentOrderDto, 'convenienceFee' | 'orderAmountMinor' | 'checkoutRestriction'> {
  if (o.convenienceFeeMinor <= 0n) return {};
  const method = o.convenienceFeeMethod;
  return {
    convenienceFee: { method, amountMinor: o.convenienceFeeMinor.toString() },
    orderAmountMinor: (o.amountMinor + o.convenienceFeeMinor).toString(),
    ...(method ? { checkoutRestriction: { method } } : {}),
  };
}

/**
 * ADR-0006 step 2 (I6 slice 3, BKG-04, PAY-01 reuse, OQ-147, OQ-218, OQ-235): the consumer of a held paid booking opens its
 * online order. Order of checks: authorisation, property and booking module (BR-ACC-01, ORG-04; staff have no checkout of a
 * consumer's booking: 403), the Idempotency-Key replay (ADR-0007: the same key answers the first answer whatever happened
 * since), the booking (another member's, another property's or tenant's, or none: 404 with one denial row), the live hold on
 * the injected clock (409 HOLD_EXPIRED even before the sweep, 409 INVALID_STATE otherwise), then Receivables' published
 * BookingCheckout, called outside every bookings transaction with the snapshot total and entity and the booking's account
 * party. Its refusals pass on (409 COLLECTING_ENTITY_CHANGED: the client re-quotes, owner ruling R10). Nothing here confirms a
 * booking: the payment's webhook and confirmation are slice 4.
 */
export class BookingPaymentService {
  constructor(private readonly d: BookingsDeps) {}

  async openOrder(
    actor: Actor,
    propertyId: string,
    bookingId: string,
    input: BookingOrderInput,
    idem: { readonly key: string; readonly requestHash: string },
    meta: RequestMeta,
  ): R<IdempotentResponse<BookingPaymentOrderDto>> {
    const permission = 'booking:create' as const;
    const e = await enterBooking(this.d, actor, propertyId, permission, meta, { type: 'booking', id: bookingId });
    if (!e.ok) return e;
    const scope = e.value;
    if (!scope.own) {
      return err(
        domainError(AppErrorCodes.FORBIDDEN, 'Only the consumer of the booking opens its payment', [{ permission }]),
      );
    }
    if (!this.d.checkout) throw new Error('the booking checkout command is not bound');
    const checkout = this.d.checkout;
    const uowScope = { tenantId: scope.tenantId, propertyId, userId: actor.userId };

    const stored = await this.d.uow.storedIdempotency({ tenantId: scope.tenantId, propertyId }, actor.userId, idem.key);
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash) {
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      }
      // Fix F3 (OQ-218): the same answer, with the hold remaining now and the payment state as Receivables holds it now.
      const first = stored.response as BookingPaymentOrderDto;
      const live = await checkout.orderState({
        tenantId: scope.tenantId,
        propertyId,
        paymentId: first.paymentId,
        userId: actor.userId,
      });
      const body: BookingPaymentOrderDto = {
        ...first,
        state: live ?? first.state,
        checkoutTimeoutSeconds: holdSecondsLeft(new Date(first.holdExpiresAt), this.d.clock.now()),
      };
      return ok({ status: stored.statusCode, body, replayed: true });
    }

    const memberId = await this.d.members.memberIdForUser({
      tenantId: scope.tenantId,
      propertyId,
      userId: actor.userId,
    });
    // H-2: a malformed id never reaches here over the API (the path pipe answers 404); it finds nothing either way.
    const booking = await this.d.uow.run(uowScope, async (tx) => {
      const b = await tx.bookings.get(bookingId);
      return b && memberId !== null && b.memberId === memberId ? b : null;
    });
    if (!booking)
      return notFoundAudited(this.d, actor, permission, scope, propertyId, { type: 'booking', id: bookingId }, meta);
    const hold = orderableHold(booking, this.d.clock.now());
    if (!hold.ok) return hold;

    const order = await checkout.openOrder(
      {
        tenantId: scope.tenantId,
        propertyId,
        timezone: scope.timezone,
        bookingId: booking.id,
        party: booking.unitId ? { kind: 'unit', id: booking.unitId } : { kind: 'member', id: booking.memberId },
        amountMinor: hold.value.totalMinor,
        collectingEntityId: hold.value.collectingEntityId,
        // Fix F4 (owner ruling R15): only the booker pays; Receivables checks that the booker may see the account now.
        openedBy: 'consumer',
        method: (input.method ?? null) as CheckoutMethod | null,
        expectedConvenienceFeeMinor: input.convenienceFeeMinor ?? null,
        actor,
        meta,
      },
      // I6 slice 4 (OQ-229): the snapshot travels beside the request; Receivables keeps it for the booking invoice.
      booking.charge ? { charge: booking.charge } : undefined,
    );
    if (!order.ok) return order;

    const body: BookingPaymentOrderDto = {
      bookingId: booking.id,
      paymentId: order.value.paymentId,
      state: order.value.state,
      amountMinor: order.value.amountMinor.toString(),
      currency: 'INR',
      checkout: { provider: 'razorpay', keyId: order.value.keyId, orderId: order.value.orderId },
      holdExpiresAt: hold.value.holdExpiresAt.toISOString(),
      // Fix F3 (OQ-218): the hold remaining once Receivables answered (the gateway call takes time), never below 0.
      checkoutTimeoutSeconds: holdSecondsLeft(hold.value.holdExpiresAt, this.d.clock.now()),
      ...feeFields(order.value),
    };
    // Fix F1: a key taken meanwhile (another booking, or the same request in flight) is a result, never a thrown error.
    return abortable(async () =>
      ok(
        await this.d.uow.run(uowScope, (tx) =>
          idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId: scope.tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => ({ status: 201, body }),
          ),
        ),
      ),
    );
  }

  /**
   * I6 slice 4 (OQ-213, OQ-236, R11; ADR-0005, ADR-0007): the booker pays a held account-credit booking from the account's usable
   * credit. Order of checks as the order's: authorisation (staff 403), the Idempotency-Key replay, the booking (another member's:
   * 404 with a denial row), the live hold on the injected clock (409 HOLD_EXPIRED, 409 INVALID_STATE). Then Receivables' published
   * `reserveCredit`, outside every bookings transaction (its refusals pass on: 422 INSUFFICIENT_CREDIT, 422
   * BOOKING_ACCOUNT_NOT_VISIBLE, 409 COLLECTING_ENTITY_CHANGED, 403 MODULE_DISABLED). Then one bookings transaction under the key:
   * the amenity lock, the clock, the booking lock and the payment decision table with the reserved credit (ADR-0006 step 4): a
   * confirmation (or pending approval) is written with its booking_payment row naming the reservation, and Receivables settles
   * from `confirmed.v1` as for a payment. A booking that can no longer be confirmed answers 409 and its credit is released.
   */
  async payFromCredit(
    actor: Actor,
    propertyId: string,
    bookingId: string,
    idem: { readonly key: string; readonly requestHash: string },
    meta: RequestMeta,
  ): R<IdempotentResponse<BookingDto>> {
    const permission = 'booking:create' as const;
    const e = await enterBooking(this.d, actor, propertyId, permission, meta, { type: 'booking', id: bookingId });
    if (!e.ok) return e;
    const scope = e.value;
    if (!scope.own) {
      return err(
        domainError(AppErrorCodes.FORBIDDEN, 'Only the consumer of the booking pays it from credit', [{ permission }]),
      );
    }
    const checkout = this.d.checkout;
    if (!checkout?.reserveCredit || !checkout.releaseCredit) throw new Error('the booking credit command is not bound');
    const reserveCredit = checkout.reserveCredit.bind(checkout);
    const releaseCredit = checkout.releaseCredit.bind(checkout);
    const uowScope = { tenantId: scope.tenantId, propertyId, userId: actor.userId };
    const stored = await this.d.uow.storedIdempotency({ tenantId: scope.tenantId, propertyId }, actor.userId, idem.key);
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      return ok({ status: stored.statusCode, body: stored.response as BookingDto, replayed: true });
    }
    const memberId = await this.d.members.memberIdForUser({
      tenantId: scope.tenantId,
      propertyId,
      userId: actor.userId,
    });
    const booking = await this.d.uow.run(uowScope, async (tx) => {
      const b = await tx.bookings.get(bookingId);
      return b && memberId !== null && b.memberId === memberId ? b : null;
    });
    if (!booking)
      return notFoundAudited(this.d, actor, permission, scope, propertyId, { type: 'booking', id: bookingId }, meta);
    const hold = creditPayableHold(booking, this.d.clock.now());
    if (!hold.ok) return hold;
    const charge = booking.charge;
    if (!charge) return err(domainError(BookingErrorCodes.INVALID_STATE, 'This booking has nothing to pay'));
    const reserved = await reserveCredit({
      tenantId: scope.tenantId,
      propertyId,
      timezone: scope.timezone,
      bookingId: booking.id,
      party: booking.unitId ? { kind: 'unit', id: booking.unitId } : { kind: 'member', id: booking.memberId },
      amountMinor: hold.value.totalMinor,
      charge,
      actor,
      meta,
    });
    if (!reserved.ok) return reserved;
    const credit = reserved.value;
    // Fix F3 (OQ-262): set when the decision table ran and did not confirm, and whether another decision already named this
    // reservation (then it is that decision's and is never released here).
    let undecided: { readonly usedElsewhere: boolean } | null = null;
    const written = await abortable(async () =>
      ok(
        await this.d.uow.run(uowScope, (tx) =>
          idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId: scope.tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => {
              // ADR-0006 / I6 plan "the race": the amenity row lock first, the clock under it, then the booking row lock.
              await tx.amenities.get(booking.amenityId, { forUpdate: true });
              const now = this.d.clock.now();
              const locked = await tx.bookings.get(booking.id, { forUpdate: true });
              const decided = locked ? await tx.payments.ofBooking(locked.id) : [];
              const alreadyPaid = decided.some((r) => r.outcome !== 'unplaced');
              const live =
                locked !== null &&
                locked.status === 'held' &&
                locked.holdExpiresAt !== null &&
                locked.holdExpiresAt > now;
              const slot = locked && !live ? await lateSlotOf(tx, locked, now) : 'free';
              const decision: ArrivalDecision = decidePaymentArrival({
                booking: locked,
                payment: { amountMinor: credit.reservedMinor, realisation: 'final', captureReview: false },
                alreadyPaid,
                slot,
                now,
                source: 'account_credit',
              });
              if (decision.kind !== 'confirm') {
                undecided = { usedElsewhere: decided.some((r) => r.reservationId === credit.reservationId) };
                // Fix F1 (OQ-213): credit confirms only a live hold; a lapsed or expired one is HOLD_EXPIRED.
                abort(creditRefusal(decision.kind === 'refused' ? decision.reason : decision.outcome));
              }
              await applyArrival(tx, this.d, decision, {
                tenantId: scope.tenantId,
                propertyId,
                before: locked,
                bookingId: booking.id,
                accountId: credit.accountId,
                amountMinor: credit.reservedMinor,
                paymentId: null,
                reservationId: credit.reservationId,
                source: 'account_credit',
                now,
              });
              return { status: 200, body: toBookingDto(decision.booking) };
            },
          ),
        ),
      ),
    );
    // OQ-213, fix F3 (OQ-262): a decision that did not confirm releases the reservation this request made, by its id, unless
    // another decision already named it (the confirming request's reservation stays for its settlement).
    const refusal = undecided as { readonly usedElsewhere: boolean } | null;
    if (!written.ok && refusal && !refusal.usedElsewhere)
      await releaseCredit({
        tenantId: scope.tenantId,
        propertyId,
        bookingId: booking.id,
        reservationId: credit.reservationId,
      });
    return written;
  }

  /**
   * Fix F13 (owner ruling R14, OQ-253; ADR-0005, ADR-0007): the booker switches a held paid booking between `online` and
   * `account_credit` while the hold is live and before any money moved for it. Order of checks as pay from credit:
   * authorisation (staff 403), the Idempotency-Key replay, the booking (another member's: 404 with a denial row), the live hold
   * (409 HOLD_EXPIRED), then Receivables' published `paymentActivity`, outside every bookings transaction: an online order in any
   * state or a credit reservation is 409 INVALID_STATE `payment_started`. Then one bookings transaction under the key: the
   * booking row lock, the version (409 VERSION_CONFLICT), no `booking_payment` row (409 `payment_started`), the domain switch,
   * the write (only the option and version; migration 0100 guards it), an audit row. The money and snapshot never change. An
   * order or a reservation that races the switch meets the decision table's source check (unplaced, the money credit).
   */
  async switchPaymentOption(
    actor: Actor,
    propertyId: string,
    bookingId: string,
    input: { readonly paymentOption: SwitchableOption; readonly version: number },
    idem: { readonly key: string; readonly requestHash: string },
    meta: RequestMeta,
  ): R<IdempotentResponse<BookingDto>> {
    const permission = 'booking:create' as const;
    const e = await enterBooking(this.d, actor, propertyId, permission, meta, { type: 'booking', id: bookingId });
    if (!e.ok) return e;
    const scope = e.value;
    if (!scope.own) {
      return err(
        domainError(AppErrorCodes.FORBIDDEN, 'Only the consumer of the booking changes how it is paid', [
          { permission },
        ]),
      );
    }
    const activityOf = this.d.checkout?.paymentActivity?.bind(this.d.checkout);
    if (!activityOf) throw new Error('the booking payment activity query is not bound');
    const uowScope = { tenantId: scope.tenantId, propertyId, userId: actor.userId };
    const stored = await this.d.uow.storedIdempotency({ tenantId: scope.tenantId, propertyId }, actor.userId, idem.key);
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== idem.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      return ok({ status: stored.statusCode, body: stored.response as BookingDto, replayed: true });
    }
    const memberId = await this.d.members.memberIdForUser({
      tenantId: scope.tenantId,
      propertyId,
      userId: actor.userId,
    });
    const booking = await this.d.uow.run(uowScope, async (tx) => {
      const b = await tx.bookings.get(bookingId);
      return b && memberId !== null && b.memberId === memberId ? b : null;
    });
    if (!booking)
      return notFoundAudited(this.d, actor, permission, scope, propertyId, { type: 'booking', id: bookingId }, meta);
    const first = switchPaymentOption(booking, input.paymentOption, this.d.clock.now());
    if (!first.ok) return first;
    const activity = await activityOf({ tenantId: scope.tenantId, propertyId, bookingId: booking.id });
    if (activity.order || activity.reservation) return err(paymentStarted());
    return abortable(async () =>
      ok(
        await this.d.uow.run(uowScope, (tx) =>
          idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId: scope.tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => {
              const locked = await tx.bookings.get(booking.id, { forUpdate: true });
              if (!locked) abort(domainError('NOT_FOUND', 'Not found'));
              if (locked.version !== input.version)
                abort(domainError('VERSION_CONFLICT', 'The record was changed by someone else; reload and retry'));
              if ((await tx.payments.ofBooking(locked.id)).length > 0) abort(paymentStarted());
              const next = must(switchPaymentOption(locked, input.paymentOption, this.d.clock.now()));
              if (!tx.bookings.switchPaymentOption) throw new Error('the booking repository does not switch options');
              if (!(await tx.bookings.switchPaymentOption(next, locked.version)))
                abort(domainError('VERSION_CONFLICT', 'The record was changed by someone else; reload and retry'));
              await tx.audit.record({
                ...auditBy(actor, meta),
                action: 'bookings.booking.payment_option_changed',
                entityType: 'booking',
                entityId: next.id,
                tenantId: scope.tenantId,
                propertyId,
                before: bookingAudit(locked),
                after: bookingAudit(next),
              });
              return { status: 200, body: toBookingDto(next) };
            },
          ),
        ),
      ),
    );
  }
}

/** Fix F13 (R14): money already moved (or is moving) for the booking: its payment option is fixed. */
const paymentStarted = () =>
  domainError(BookingErrorCodes.INVALID_STATE, 'A payment of this booking has started; its payment option is fixed', [
    { entity: 'Booking', reason: 'payment_started' },
  ]);

/** OQ-213: the answer of a credit payment the decision table did not confirm (the reason code in details). */
function creditRefusal(outcome: string) {
  const expired =
    outcome === 'hold_expired' || outcome === 'slot_taken' || outcome === 'capacity_full' || outcome === 'start_passed';
  return domainError(
    expired ? BookingErrorCodes.HOLD_EXPIRED : BookingErrorCodes.INVALID_STATE,
    expired ? 'The hold on this slot has expired; quote again' : 'This booking cannot be paid now',
    [{ reason: outcome }],
  );
}
