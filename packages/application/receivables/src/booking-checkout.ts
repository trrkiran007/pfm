import type { ConvenienceFeeMethod } from '@propsquare/domain-receivables';
import type { RequestMeta } from '@propsquare/application-kernel';
import { ok, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';
import type {
  BookingChargeSnapshotInput,
  BookingCreditRequest,
  BookingCreditReservation,
  BookingFeeQuoteDto,
  BookingOrderRequest,
  OnlinePaymentService,
} from './online-payments';
import type {
  BookingInvoiceChargeRequest,
  BookingOfflineDetails,
  BookingOfflineRecorded,
  BookingOfflineRequest,
  BookingPaymentRefs,
  BookingStaffPayments,
} from './booking-staff-payments';
import type { PaymentRow } from './ports';

export type {
  BookingChargeSnapshotInput,
  BookingCreditRequest,
  BookingCreditReservation,
  BookingFeeQuoteDto,
  BookingOrderRequest,
} from './online-payments';

/**
 * I6 slice 3 (BKG-04, PAY-01, OQ-218): the order Bookings gives the consumer's hosted checkout. Plain values (bigint paise); never
 * a secret (BR-PAY-09): the public key id and the gateway order id only.
 */
export interface BookingOrder {
  readonly paymentId: string;
  readonly state: PaymentRow['state'];
  readonly amountMinor: bigint;
  readonly keyId: string;
  readonly orderId: string;
  /** Fix F6 (PAY-09, R17): the payer-borne fee and its method (0 and null when none); the gateway order is the sum. */
  readonly convenienceFeeMinor: bigint;
  readonly convenienceFeeMethod: ConvenienceFeeMethod | null;
}

/**
 * Receivables' published booking checkout command (ADR-0005, ADR-0006 step 2, I6 plan "BookingCheckout.openOrder"). It runs
 * in Receivables' own transactions, is idempotent per booking (asking again answers the same payment) and may fail: the
 * caller leaves the hold to expire (ADR-0006). A refusal is a typed error: 409 COLLECTING_ENTITY_CHANGED when the entity in
 * force is not the snapshot's (OQ-235), 422 GATEWAY_NOT_CONFIGURED, 503 GATEWAY_UNAVAILABLE, 429 RATE_LIMITED, 403
 * MODULE_DISABLED (billing). Account credit and offline booking payments arrive with slices 4 and 6.
 */
export class BookingCheckout {
  constructor(
    private readonly online: OnlinePaymentService,
    /** I6 slice 6 (BKG-06): the staff booking commands (absent where staff bookings are not bound). */
    private readonly staff?: BookingStaffPayments,
  ) {}

  private staffCommands(): BookingStaffPayments {
    if (!this.staff) throw new Error('the staff booking commands are not bound');
    return this.staff;
  }

  /** I6 slice 6 (BKG-06, OQ-214): whether an offline booking payment would post at once (422 when it needs an approval). */
  offlinePlan(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly amountMinor: bigint;
    readonly offline: BookingOfflineDetails;
    readonly actor: Actor;
    readonly meta?: RequestMeta;
  }): Promise<Result<true, DomainError>> {
    return this.staffCommands().offlinePlan(input);
  }

  /** I6 slice 6 (BKG-06, OQ-214): records the offline payment of a staff booking's hold; idempotent per booking. */
  recordOffline(input: BookingOfflineRequest): Promise<Result<BookingOfflineRecorded, DomainError>> {
    return this.staffCommands().recordOffline(input);
  }

  /** I6 slice 6 (BKG-06, OQ-215): keeps the add-to-invoice charge of a staff booking and names its account; idempotent. */
  chargeToInvoice(input: BookingInvoiceChargeRequest): Promise<Result<{ readonly accountId: string }, DomainError>> {
    return this.staffCommands().chargeToInvoice(input);
  }

  /** I6 slice 6 (BKG-06, API-08): the offline payment, receipt and booking invoice ids of bookings, where known. */
  paymentRefs(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingIds: readonly string[];
  }): Promise<ReadonlyMap<string, BookingPaymentRefs>> {
    return this.staff ? this.staff.paymentRefs(input) : Promise.resolve(new Map());
  }

  async openOrder(
    input: BookingOrderRequest,
    /** I6 slice 4 (OQ-229): the booking's charge snapshot, kept with the order for the booking invoice. */
    extra?: { readonly charge: BookingChargeSnapshotInput },
  ): Promise<Result<BookingOrder, DomainError>> {
    const r = await this.online.openBookingOrder(extra ? { ...input, charge: extra.charge } : input);
    if (!r.ok) return r;
    return ok({
      paymentId: r.value.paymentId,
      state: r.value.state,
      amountMinor: BigInt(r.value.amountMinor),
      keyId: r.value.checkout.keyId,
      orderId: r.value.checkout.orderId,
      convenienceFeeMinor: BigInt(r.value.convenienceFee?.amountMinor ?? 0),
      convenienceFeeMethod: r.value.convenienceFee?.method ?? null,
    });
  }

  /** Fix F3 (OQ-218): the payment state of a booking order now; null when there is none. */
  orderState(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly paymentId: string;
    readonly userId: string;
  }): Promise<string | null> {
    return this.online.bookingOrderState(input);
  }

  /**
   * I6 slice 4 (OQ-213, OQ-236): reserves the account's usable credit for a held booking when it covers the total (422
   * INSUFFICIENT_CREDIT otherwise), in Receivables' own transaction; idempotent per booking.
   */
  reserveCredit(input: BookingCreditRequest): Promise<Result<BookingCreditReservation, DomainError>> {
    return this.online.reserveBookingCredit(input);
  }

  /** I6 slice 4 (OQ-213): releases a booking's account-credit reservations when Bookings could not confirm it; idempotent. */
  releaseCredit(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly bookingId: string;
    readonly reservationId: string;
  }) {
    return this.online.releaseBookingCredit(input);
  }

  /** Fix F13 (R14, OQ-253): whether the booking has an online order (any state) or a credit reservation; read-only. */
  paymentActivity(input: { readonly tenantId: string; readonly propertyId: string; readonly bookingId: string }) {
    return this.online.bookingPaymentActivity(input);
  }

  /** Fix F6 (PAY-09, OQ-246, R17): the convenience fee per online method on a booking total; null when none applies. */
  convenienceFees(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly amountMinor: bigint;
  }): Promise<BookingFeeQuoteDto | null> {
    return this.online.bookingFeeQuote(input);
  }
}
