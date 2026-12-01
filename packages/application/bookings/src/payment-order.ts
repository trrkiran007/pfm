import {
  appError,
  AppErrorCodes,
  idempotentWrite,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import { orderableHold } from '@propsquare/domain-bookings';
import { domainError, err, isUuid, ok, type Actor } from '@propsquare/shared-kernel';
import { enterBooking, notFoundAudited } from './access';
import { validation } from './booking-service';
import type { BookingsDeps, R } from './ports';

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
  /** OQ-218: the client closes hosted checkout after this many seconds, the hold remaining when the order was answered. */
  readonly checkoutTimeoutSeconds: number;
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
    if (!isUuid(bookingId)) return err(validation('bookingId', 'must be a booking id'));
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
      return ok({ status: stored.statusCode, body: stored.response as BookingPaymentOrderDto, replayed: true });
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
    const now = this.d.clock.now();
    const hold = orderableHold(booking, now);
    if (!hold.ok) return hold;
    if (!this.d.checkout) throw new Error('the booking checkout command is not bound');

    const order = await this.d.checkout.openOrder({
      tenantId: scope.tenantId,
      propertyId,
      timezone: scope.timezone,
      bookingId: booking.id,
      party: booking.unitId ? { kind: 'unit', id: booking.unitId } : { kind: 'member', id: booking.memberId },
      amountMinor: hold.value.totalMinor,
      collectingEntityId: hold.value.collectingEntityId,
      actor,
      meta,
    });
    if (!order.ok) return order;

    const body: BookingPaymentOrderDto = {
      bookingId: booking.id,
      paymentId: order.value.paymentId,
      state: order.value.state,
      amountMinor: order.value.amountMinor.toString(),
      currency: 'INR',
      checkout: { provider: 'razorpay', keyId: order.value.keyId, orderId: order.value.orderId },
      holdExpiresAt: hold.value.holdExpiresAt.toISOString(),
      checkoutTimeoutSeconds: hold.value.remainingSeconds,
    };
    return ok(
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
    );
  }
}
