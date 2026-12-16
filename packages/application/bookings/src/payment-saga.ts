import { auditBy, systemRequest, type AuditEntry, type RequestMeta } from '@propsquare/application-kernel';
import {
  decidePaymentArrival,
  decidePaymentReversal,
  DEFAULT_BOOKING_SETTINGS,
  lateSlotCheck,
  overlapsAnyBlackout,
  type ArrivalDecision,
  type ArrivalSource,
  type ArrivingPayment,
  type Booking,
  type UnplacedOutcome,
} from '@propsquare/domain-bookings';
import type { Actor, Clock, IdGenerator } from '@propsquare/shared-kernel';
import { bookingAudit } from './booking-audit';
import { BookingEvents, bookingPayload, chargeFacts, lifecyclePayload } from './events';
import type { BookingPaymentRow, BookingsMonitor, BookingsTx, BookingsUnitOfWork } from './ports';

/** Inbox consumer names (ADR-0006): stable, part of the dedupe key. */
export const BOOKING_PAYMENT_CONSUMER = 'bookings.payment-succeeded';
export const BOOKING_REVERSAL_CONSUMER = 'bookings.payment-reversed';
/** Fix F12 (BKG-10): the payer's notice of an unplaced payment, sent from the committed `payment-unplaced.v1`. */
export const BOOKING_UNPLACED_NOTICE_CONSUMER = 'bookings.payment-unplaced-notice';
/** I6 slice 5 (BKG-10 paid): the member's "refund credited" notice, sent from `receivables.booking-refund.credited.v1`. */
export const BOOKING_REFUND_NOTICE_CONSUMER = 'bookings.refund-credited-notice';
/** I6 slice 8 (BKG-10, BKG-12): the inbox consumer of the "deposit released" notice (credited.v1 with origin deposit_release). */
export const BOOKING_DEPOSIT_NOTICE_CONSUMER = 'bookings.deposit-released-notice';
/**
 * I6 slice 8 (BKG-10, BKG-12): the inbox consumer of the "deposit forfeited" notice, from the bookings decision itself
 * (`bookings.deposit.released.v1`, state forfeited): a forfeiture credits nothing, so no credited.v1 follows it.
 */
export const BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER = 'bookings.deposit-forfeited-notice';
/** NFR-13 (I6 plan): booking payments that confirmed nothing; ids and outcome only. */
export const BOOKING_PAYMENT_UNPLACED_METRIC = 'booking_payment_unplaced';
/** OQ-217: the staff alert of a confirmed booking whose payment was reversed (ids only). */
export const BOOKING_PAYMENT_REVERSED_ALERT = 'booking_payment_reversed';

const HOUR_MS = 3_600_000;

export interface BookingPaymentDeciderDeps {
  readonly uow: BookingsUnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly monitor?: BookingsMonitor | undefined;
}

/** The worker's parse of `receivables.payment.succeeded.v1` (lenient; ids, codes and digit-string paise). */
export interface PaymentSucceededInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: {
    readonly paymentId: string;
    readonly accountId: string;
    readonly amountMinor: string;
    readonly realisation: 'final' | 'subject_to_realisation';
    readonly purpose?: 'invoices' | 'booking' | undefined;
    readonly bookingId?: string | undefined;
    readonly captureReview?: 'amount_mismatch' | 'second_capture' | undefined;
    /** I6 slice 6 (BKG-06): an offline payment of a staff booking is decided as `offline` (the booking's option). */
    readonly channel?: 'online' | 'offline' | undefined;
  };
}

/** The worker's parse of `receivables.payment.reversed.v1` (the fields this consumer reads). */
export interface PaymentReversedInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: {
    readonly paymentId: string;
    readonly accountId: string;
    readonly purpose?: 'invoices' | 'booking' | undefined;
    readonly bookingId?: string | undefined;
    /** Fix F8 (architect m4): the reversed payment's channel (always on the payload), so a placeholder keeps its source. */
    readonly channel?: 'online' | 'offline' | undefined;
  };
}

/** The worker's lenient parse of `receivables.booking-refund.credited.v1` (the fields the notice reads). */
export interface RefundCreditedInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: {
    readonly bookingId: string;
    readonly origin: 'booking_refund' | 'deposit_release';
    readonly requestedMinor: string;
    readonly creditedMinor: string;
    readonly appliedMinor: string;
  };
}

/** The worker's lenient parse of `bookings.deposit.released.v1` (the fields the forfeiture notice reads). */
export interface DepositDecidedInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: {
    readonly bookingId: string;
    readonly memberId: string;
    readonly state: 'released' | 'partially_released' | 'forfeited';
    readonly heldMinor: string;
    readonly deductedMinor: string;
  };
}

export type ArrivalOutcome = 'confirmed' | 'pending_approval' | 'unplaced' | 'ignored' | 'duplicate';
export type UnplacedNoticeOutcome = 'sent' | 'skipped' | 'duplicate';

/** The worker's parse of `bookings.booking.payment-unplaced.v1` (the fields the notice reads). */
export interface PaymentUnplacedInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string | null;
  readonly payload: {
    readonly bookingId: string;
    readonly memberId: string | null;
    readonly paymentId: string;
    readonly amountMinor: string;
    readonly outcome: string;
  };
}
export type ReversalOutcome = 'cancelled' | 'flagged' | 'recorded' | 'ignored' | 'duplicate';

const systemAudit = (ids: IdGenerator, b: Booking, action: string, before: Booking): AuditEntry => ({
  action,
  entityType: 'booking',
  entityId: b.id,
  tenantId: b.tenantId,
  propertyId: b.propertyId,
  actorUserId: null,
  actorKind: 'system',
  meta: systemRequest(ids.next()),
  before: bookingAudit(before),
  after: bookingAudit(b),
});

/**
 * One decided arrival of money for a booking, in the caller's transaction (amenity lock and booking lock already held): the
 * moved booking written with its reminders, audit and event (a confirmation carries the charge facts Receivables settles from,
 * AMN-04), or the unplaced announcement (BR-BKG-03); and its `booking_payment` row. Shared by the payment consumer and pay from
 * credit (OQ-213).
 */
export async function applyArrival(
  tx: BookingsTx,
  d: { readonly ids: IdGenerator; readonly monitor?: BookingsMonitor | undefined },
  decision: Exclude<ArrivalDecision, { readonly kind: 'refused' }>,
  input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly before: Booking | null;
    readonly bookingId: string;
    readonly accountId: string;
    readonly amountMinor: bigint;
    readonly paymentId: string | null;
    readonly reservationId: string | null;
    readonly source: ArrivalSource;
    readonly now: Date;
    /**
     * Fix F7 (contract-tester H3): the staff member and request that decided it in their own request (a staff offline or
     * add-to-invoice booking); absent for a consumer of a Receivables event (the system decided).
     */
    readonly by?: { readonly actor: Actor; readonly meta: RequestMeta };
  },
): Promise<BookingPaymentRow> {
  const row = (outcome: BookingPaymentRow['outcome'], reason: string | null): BookingPaymentRow => ({
    id: d.ids.next(),
    bookingId: input.bookingId,
    paymentId: input.paymentId,
    reservationId: input.reservationId,
    accountId: input.accountId,
    amountMinor: input.amountMinor,
    source: input.source,
    outcome,
    reason,
  });
  if (decision.kind === 'confirm') {
    const before = input.before as Booking;
    const next = decision.booking;
    if (!(await tx.bookings.update(next, before.version, input.now)))
      throw new Error(`booking ${next.id} changed under its row lock`);
    if (next.status === 'confirmed') {
      const settings = (await tx.settings.get()) ?? DEFAULT_BOOKING_SETTINGS;
      const reminders = settings.reminderOffsetsHours
        .map((offsetHours) => ({ offsetHours, dueAt: new Date(next.startsAt.getTime() - offsetHours * HOUR_MS) }))
        .filter((r) => r.dueAt.getTime() > input.now.getTime());
      if (reminders.length > 0) await tx.bookings.addReminders(next.id, reminders);
    }
    const confirmed = next.status === 'confirmed';
    const action = confirmed ? 'bookings.booking.confirmed' : 'bookings.booking.pending-approval';
    await tx.audit.record(
      input.by
        ? {
            ...systemAudit(d.ids, next, action, before),
            ...auditBy(input.by.actor, input.by.meta),
          }
        : systemAudit(d.ids, next, action, before),
    );
    await tx.outbox.append({
      type: confirmed ? BookingEvents.confirmed : BookingEvents.pendingApproval,
      tenantId: next.tenantId,
      propertyId: next.propertyId,
      aggregateId: next.id,
      payload: confirmed ? { ...bookingPayload(next), ...chargeFacts(next, input.accountId) } : bookingPayload(next),
    });
    const r = row(next.status === 'confirmed' ? 'confirmed' : 'pending_approval', null);
    await tx.payments.insert(r);
    return r;
  }
  const b = input.before;
  const r = row('unplaced', decision.outcome);
  await tx.payments.insert(r);
  if (input.paymentId !== null) {
    await tx.outbox.append({
      type: BookingEvents.paymentUnplaced,
      tenantId: input.tenantId,
      propertyId: input.propertyId,
      aggregateId: input.bookingId,
      payload: unplacedPayload(
        b,
        input.bookingId,
        input.accountId,
        input.paymentId,
        input.amountMinor,
        decision.outcome,
      ),
    });
  }
  d.monitor?.count(BOOKING_PAYMENT_UNPLACED_METRIC, { bookingId: input.bookingId, outcome: decision.outcome });
  return r;
}

const unplacedPayload = (
  b: Booking | null,
  bookingId: string,
  accountId: string,
  paymentId: string,
  amountMinor: bigint,
  outcome: UnplacedOutcome,
): Record<string, unknown> => ({
  bookingId,
  amenityId: b?.amenityId ?? null,
  memberId: b?.memberId ?? null,
  unitId: b?.unitId ?? null,
  accountId,
  paymentId,
  amountMinor: amountMinor.toString(),
  bookingStatus: b?.status ?? null,
  outcome,
});

/**
 * The slot re-check of a late arrival, under the amenity lock (BR-BKG-01, BR-BKG-02, AMN-09): the other bookings that block
 * time over the booking's range at `now`, the amenity's capacity, and whether it is still open (active, no blackout over it).
 */
export async function lateSlotOf(tx: BookingsTx, b: Booking, now: Date) {
  const amenity = await tx.amenities.get(b.amenityId);
  if (!amenity) return 'slot_taken' as const;
  const others = await tx.bookings.overlapping(b.amenityId, b.startsAt, b.blockedUntil);
  const blackouts = await tx.blackouts.list(b.amenityId);
  const open = amenity.status === 'active' && !overlapsAnyBlackout(b.startsAt, b.endsAt, blackouts);
  return lateSlotCheck(b, others, { capacity: amenity.capacity, open }, now);
}

/**
 * ADR-0006 steps 4 and 6 (I6 slice 4; BR-BKG-03, OQ-09, OQ-216, OQ-217, OQ-224): the Bookings consumers of Receivables' payment
 * events. Each event is handled in one bookings transaction with its inbox row. A payment for a booking: the amenity row lock
 * first, the clock read under it (I3 rule: decisions use the injected clock), then the booking row lock, the decision table,
 * and one `booking_payment` row per payment id. A reversal touches the booking row alone (it only releases capacity).
 */
export class BookingPaymentDecider {
  constructor(private readonly d: BookingPaymentDeciderDeps) {}

  async paymentSucceeded(e: PaymentSucceededInput): Promise<ArrivalOutcome> {
    if (e.propertyId === null) throw new Error(`payment event ${e.eventId} has no property`);
    const p = e.payload;
    const scope = { tenantId: e.tenantId, propertyId: e.propertyId, userId: null };
    const result = await this.d.uow.run(scope, async (tx) => {
      if (await tx.inbox.seen(BOOKING_PAYMENT_CONSUMER, e.eventId)) return { outcome: 'duplicate' as const };
      const done = async <T extends ArrivalOutcome>(outcome: T) => {
        await tx.inbox.record(BOOKING_PAYMENT_CONSUMER, e.eventId, e.tenantId);
        return { outcome };
      };
      if (p.purpose !== 'booking' || !p.bookingId) return done('ignored');
      if (await tx.payments.forPayment(p.paymentId)) return done('duplicate');
      const amountMinor = BigInt(p.amountMinor);
      const payment: ArrivingPayment = {
        amountMinor,
        realisation: p.realisation,
        captureReview: p.captureReview !== undefined,
      };
      const found = await tx.bookings.get(p.bookingId);
      let booking: Booking | null = null;
      let now = this.d.clock.now();
      if (found) {
        // ADR-0006 / I6 plan "the race": the amenity row lock first, then the booking row lock.
        await tx.amenities.get(found.amenityId, { forUpdate: true });
        now = this.d.clock.now();
        booking = await tx.bookings.get(p.bookingId, { forUpdate: true });
        // Under the locks a delivery of the same event or payment that ran meanwhile is visible: it decides nothing again.
        if (await tx.inbox.seen(BOOKING_PAYMENT_CONSUMER, e.eventId)) return { outcome: 'duplicate' as const };
        if (await tx.payments.forPayment(p.paymentId)) return done('duplicate');
      }
      const alreadyPaid = booking
        ? (await tx.payments.ofBooking(booking.id)).some((r) => r.outcome !== 'unplaced')
        : false;
      const needsSlot =
        booking !== null &&
        !(booking.status === 'held' && booking.holdExpiresAt !== null && booking.holdExpiresAt > now);
      const slot = needsSlot && booking ? await lateSlotOf(tx, booking, now) : 'free';
      // I6 slice 6 (BKG-06): a staff offline payment for a booking is decided here too when its recording request never decided
      // it (a crash between Receivables' commit and the decision); the booking_payment row per payment id keeps it once.
      const source = p.channel === 'offline' ? ('offline' as const) : ('online' as const);
      const decision = decidePaymentArrival({ booking, payment, alreadyPaid, slot, now, source });
      // Fix F1: only reserved account credit (and an add-to-invoice charge) is ever refused, never a payment.
      if (decision.kind === 'refused') throw new Error(`payment ${p.paymentId} met a credit-only refusal`);
      await applyArrival(tx, this.d, decision, {
        tenantId: e.tenantId,
        propertyId: scope.propertyId,
        before: booking,
        bookingId: p.bookingId,
        accountId: p.accountId,
        amountMinor,
        paymentId: p.paymentId,
        reservationId: null,
        source,
        now,
      });
      if (decision.kind === 'confirm') return done(decision.booking.status as 'confirmed' | 'pending_approval');
      return done('unplaced' as const);
    });
    // Fix F12: the payer's notice leaves through the outbox (payment-unplaced.v1, consumed by notifyUnplaced), never here.
    return result.outcome;
  }

  /**
   * Fix F12 (BKG-10 paid, ADR-0006): "payment received but the slot was lost, kept as credit", from the committed
   * `payment-unplaced.v1`: the bookings inbox dedupes; the notice is sent before the inbox row with the event id as its
   * idempotency key, so a crash in between resends the same notice and the adapter drops it. A payment whose booking was not
   * found (no member) tells nobody. Ids only (notification port fake until I7).
   */
  async notifyUnplaced(e: PaymentUnplacedInput): Promise<UnplacedNoticeOutcome> {
    if (e.propertyId === null) throw new Error(`bookings event ${e.eventId} has no property`);
    const propertyId = e.propertyId;
    const p = e.payload;
    const scope = { tenantId: e.tenantId, propertyId, userId: null };
    return this.d.uow.run(scope, async (tx) => {
      if (await tx.inbox.seen(BOOKING_UNPLACED_NOTICE_CONSUMER, e.eventId)) return 'duplicate' as const;
      if (p.memberId)
        await tx.notifications.request({
          tenantId: e.tenantId,
          propertyId,
          recipient: { memberId: p.memberId },
          templateKey: 'booking.payment_unplaced',
          data: { bookingId: p.bookingId, paymentId: p.paymentId, amountMinor: p.amountMinor },
          idempotencyKey: e.eventId,
        });
      await tx.inbox.record(BOOKING_UNPLACED_NOTICE_CONSUMER, e.eventId, e.tenantId);
      return p.memberId ? ('sent' as const) : ('skipped' as const);
    });
  }

  /**
   * I6 slice 5 (BKG-10 paid, OQ-210): "refund credited" to the booking's member, from the committed
   * `receivables.booking-refund.credited.v1` with origin `booking_refund` (the deposit release notice is slice 8). The bookings
   * inbox dedupes; the notice carries the event id as its idempotency key. Ids and paise only.
   */
  async notifyRefundCredited(e: RefundCreditedInput): Promise<UnplacedNoticeOutcome> {
    if (e.propertyId === null) throw new Error(`receivables event ${e.eventId} has no property`);
    const propertyId = e.propertyId;
    const p = e.payload;
    return this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(BOOKING_REFUND_NOTICE_CONSUMER, e.eventId)) return 'duplicate' as const;
      const b = p.origin === 'booking_refund' ? await tx.bookings.get(p.bookingId) : null;
      if (b)
        await tx.notifications.request({
          tenantId: e.tenantId,
          propertyId,
          recipient: { memberId: b.memberId },
          templateKey: 'booking.refund_credited',
          data: {
            bookingId: p.bookingId,
            requestedMinor: p.requestedMinor,
            creditedMinor: p.creditedMinor,
            appliedMinor: p.appliedMinor,
          },
          idempotencyKey: e.eventId,
        });
      await tx.inbox.record(BOOKING_REFUND_NOTICE_CONSUMER, e.eventId, e.tenantId);
      return b ? ('sent' as const) : ('skipped' as const);
    });
  }

  /**
   * I6 slice 8 (BKG-10, BKG-12): "deposit released" to the booking's member, from the committed
   * `receivables.booking-refund.credited.v1` with origin `deposit_release` (what Receivables credited, after its cap). Its own
   * inbox consumer, so the refund notice above is unchanged; another origin is skipped (and recorded). Ids and paise only; the
   * event id is the notice's idempotency key.
   */
  async notifyDepositReleased(e: RefundCreditedInput): Promise<UnplacedNoticeOutcome> {
    if (e.propertyId === null) throw new Error(`receivables event ${e.eventId} has no property`);
    const propertyId = e.propertyId;
    const p = e.payload;
    return this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(BOOKING_DEPOSIT_NOTICE_CONSUMER, e.eventId)) return 'duplicate' as const;
      const b = p.origin === 'deposit_release' ? await tx.bookings.get(p.bookingId) : null;
      // OQ-296: the decision's held and deducted amounts, read with the booking (the event is unchanged), so the template can say
      // what a partial release kept. Paise only, never the reason.
      const decision = b && tx.deposits ? ((await tx.deposits.ofBookings([b.id]))[0] ?? null) : null;
      if (b)
        await tx.notifications.request({
          tenantId: e.tenantId,
          propertyId,
          recipient: { memberId: b.memberId },
          templateKey: 'booking.deposit_released',
          data: {
            bookingId: p.bookingId,
            requestedMinor: p.requestedMinor,
            creditedMinor: p.creditedMinor,
            appliedMinor: p.appliedMinor,
            // R23 / OQ-370: held and deducted are always sent. Without a decision row, held is the booking's deposit and
            // deducted what was not credited (held - credited, never below 0).
            ...depositAmounts(decision, b.depositMinor, BigInt(p.creditedMinor)),
          },
          idempotencyKey: e.eventId,
        });
      await tx.inbox.record(BOOKING_DEPOSIT_NOTICE_CONSUMER, e.eventId, e.tenantId);
      return b ? ('sent' as const) : ('skipped' as const);
    });
  }

  /**
   * I6 slice 8 (BKG-10, BKG-12): "deposit forfeited" to the booking's member, from the committed `bookings.deposit.released.v1`
   * with state forfeited (released 0: Receivables credits nothing and emits no credited.v1). A release in full or in part is
   * skipped (recorded): its credited.v1 tells the member. Ids and paise only, never the reason; the event id is the idempotency key.
   */
  async notifyDepositForfeited(e: DepositDecidedInput): Promise<UnplacedNoticeOutcome> {
    if (e.propertyId === null) throw new Error(`bookings event ${e.eventId} has no property`);
    const propertyId = e.propertyId;
    const p = e.payload;
    return this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: null }, async (tx) => {
      if (await tx.inbox.seen(BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER, e.eventId)) return 'duplicate' as const;
      const forfeited = p.state === 'forfeited';
      if (forfeited)
        await tx.notifications.request({
          tenantId: e.tenantId,
          propertyId,
          recipient: { memberId: p.memberId },
          templateKey: 'booking.deposit_forfeited',
          // R23 / OQ-370: released = held - deducted ('0' when fully forfeited), so the template's {{deposit.released}} renders.
          data: {
            bookingId: p.bookingId,
            heldMinor: p.heldMinor,
            deductedMinor: p.deductedMinor,
            creditedMinor: nonNegative(BigInt(p.heldMinor) - BigInt(p.deductedMinor)).toString(),
          },
          idempotencyKey: e.eventId,
        });
      await tx.inbox.record(BOOKING_DEPOSIT_FORFEIT_NOTICE_CONSUMER, e.eventId, e.tenantId);
      return forfeited ? ('sent' as const) : ('skipped' as const);
    });
  }

  async paymentReversed(e: PaymentReversedInput): Promise<ReversalOutcome> {
    if (e.propertyId === null) throw new Error(`payment event ${e.eventId} has no property`);
    const p = e.payload;
    const scope = { tenantId: e.tenantId, propertyId: e.propertyId, userId: null };
    const result = await this.d.uow.run(scope, async (tx) => {
      if (await tx.inbox.seen(BOOKING_REVERSAL_CONSUMER, e.eventId)) return 'duplicate' as const;
      const done = async <T extends ReversalOutcome>(outcome: T) => {
        await tx.inbox.record(BOOKING_REVERSAL_CONSUMER, e.eventId, e.tenantId);
        return outcome;
      };
      if (p.purpose !== 'booking' || !p.bookingId) return done('ignored');
      // The booking row lock first (a reversal only releases capacity): two deliveries of one reversal run one after the other.
      const locked = await tx.bookings.get(p.bookingId, { forUpdate: true });
      if (await tx.inbox.seen(BOOKING_REVERSAL_CONSUMER, e.eventId)) return 'duplicate' as const;
      const decided = await tx.payments.forPayment(p.paymentId);
      if (!decided) {
        // Reordered delivery: the reversal came first; the success that follows must confirm nothing.
        await tx.payments.insert({
          id: this.d.ids.next(),
          bookingId: p.bookingId,
          paymentId: p.paymentId,
          reservationId: null,
          accountId: p.accountId,
          amountMinor: 0n,
          // Fix F8 (architect m4): the reversed payment's own source (a staff offline payment stays offline).
          source: p.channel === 'offline' ? 'offline' : 'online',
          outcome: 'unplaced',
          reason: 'payment_reversed',
        });
        return done('recorded');
      }
      const booking = locked;
      if (!booking) return done('ignored');
      const now = this.d.clock.now();
      const decision = decidePaymentReversal(booking, decided.outcome, now);
      if (decision.kind === 'none') return done('ignored');
      const next = decision.booking;
      if (!(await tx.bookings.update(next, booking.version, now)))
        throw new Error(`booking ${next.id} changed under its row lock`);
      if (decision.kind === 'cancel') {
        await tx.bookings.voidReminders(next.id, now);
        await tx.audit.record(systemAudit(this.d.ids, next, 'bookings.booking.cancelled', booking));
        await tx.outbox.append({
          type: BookingEvents.cancelled,
          tenantId: next.tenantId,
          propertyId: next.propertyId,
          aggregateId: next.id,
          // Fix F2 (OQ-212): the status it left, so Receivables releases only before confirmation.
          payload: { ...lifecyclePayload(next), systemReason: 'payment_reversed', previousStatus: booking.status },
        });
        return done('cancelled');
      }
      await tx.audit.record(systemAudit(this.d.ids, next, 'bookings.booking.payment_reversed', booking));
      // Fix F12 (owner ruling R20, OQ-261): the flag and its event in one transaction (I7 notifies staff from it).
      await tx.outbox.append({
        type: BookingEvents.paymentReversed,
        tenantId: next.tenantId,
        propertyId: next.propertyId,
        aggregateId: next.id,
        payload: {
          bookingId: next.id,
          paymentId: p.paymentId,
          amenityId: next.amenityId,
          occurredAt: now.toISOString(),
        },
      });
      return done('flagged');
    });
    if (result === 'flagged')
      this.d.monitor?.alert(BOOKING_PAYMENT_REVERSED_ALERT, {
        tenantId: e.tenantId,
        propertyId: e.propertyId,
        bookingId: p.bookingId ?? '',
        paymentId: p.paymentId,
      });
    return result;
  }
}

const nonNegative = (n: bigint): bigint => (n < 0n ? 0n : n);

/** R23 / OQ-370: the deposit amounts of a released-deposit notice (paise strings). */
function depositAmounts(
  decision: { readonly heldMinor: bigint; readonly deductedMinor: bigint } | null,
  bookingDepositMinor: bigint,
  creditedMinor: bigint,
): { heldMinor: string; deductedMinor: string } {
  if (decision) return { heldMinor: decision.heldMinor.toString(), deductedMinor: decision.deductedMinor.toString() };
  return {
    heldMinor: bookingDepositMinor.toString(),
    deductedMinor: nonNegative(bookingDepositMinor - creditedMinor).toString(),
  };
}
