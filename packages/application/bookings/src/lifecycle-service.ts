import {
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  must,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import { domainError, err, ok, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';
import {
  approveBooking,
  cancelBooking,
  checkInBooking,
  completeBooking,
  DEFAULT_BOOKING_SETTINGS,
  markNoShow,
  newBlackout,
  previewCancellation,
  rejectBooking,
  type Booking,
  type Blackout,
  type CancelInitiator,
} from '@propsquare/domain-bookings';
import {
  auditDenialAfter,
  enter,
  enterBooking,
  versionConflict,
  type BookingEntered,
  type Deny,
  type Entered,
} from './access';
import { BookingEvents, chargeFacts, lifecyclePayload } from './events';
import { toBookingDto, type BookingDto, type CancellationPreviewDto } from './dto';
import { depositsOf, withDeposit } from './deposit-release';
import { answerAsRead, oneAsRead } from './payment-refs';
import { withDepositMode } from './read-decision';
import { appendRefundDue, refundSplitPayload } from './refunds';
import { bookingAudit } from './booking-service';
import type { BookingsDeps, BookingsTx, R } from './ports';

const HOUR_MS = 3_600_000;

/** OQ-54: only staff mark a cancellation as the property's. */
const propertyInitiatedForbidden = (): DomainError =>
  domainError('FORBIDDEN', 'Only staff may mark a cancellation as initiated by the property', [
    { field: 'propertyInitiated' },
  ]);

/** AMN-09 closure answer: the blackout created and the bookings it cancelled (identifiers only). */
export interface ClosureDto {
  readonly blackout: {
    readonly id: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly reason: string;
    readonly closure: true;
  };
  readonly cancelledBookingIds: readonly string[];
}

export interface ClosureInput {
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly reason: string;
  readonly idempotency: { readonly key: string; readonly requestHash: string };
}

export interface CancelBookingInput {
  readonly version: number;
  readonly reason: string | null;
  /** OQ-54 (I6 slice 5): staff mark the cancellation as the property's (100% refund, reason required); never a consumer. */
  readonly propertyInitiated?: boolean;
  readonly idempotency: { readonly key: string; readonly requestHash: string };
}

/** The domain transition a lifecycle write applies to a locked booking. */
type Transition = (b: Booking, now: Date, graceMinutes: number) => Result<Booking, DomainError>;

interface WriteSpec {
  readonly permission: 'booking:update' | 'booking:delete';
  /** BKG-11: attendance actions need the `bkg.attendance` flag (404 FEATURE_DISABLED when off). */
  readonly attendance: boolean;
  readonly action: string;
  readonly event: string;
  readonly apply: Transition;
}

/**
 * Slice 4 booking lifecycle (BKG-07, BKG-08, BKG-11, AMN-09). Every write runs in one transaction: the booking row
 * is locked FOR UPDATE, the section 12 transition and the optimistic version are checked, then the row, its audit
 * record and its outbox event commit together (ADR-0006). Closures lock the amenity first, then the affected
 * bookings, the same order as booking creation.
 */
export class BookingLifecycleService {
  constructor(private readonly d: BookingsDeps) {}

  /** BKG-07: approve a pending booking (booking:update, OQ-38). */
  approve(actor: Actor, propertyId: string, bookingId: string, version: number, meta: RequestMeta): R<BookingDto> {
    return this.write(actor, propertyId, bookingId, meta, {
      permission: 'booking:update',
      attendance: false,
      action: 'bookings.booking.approved',
      event: BookingEvents.approved,
      apply: (b, now) => approveBooking(b, now, version),
    });
  }

  /** BKG-07: reject a pending booking with a reason (booking:update, OQ-38). */
  reject(
    actor: Actor,
    propertyId: string,
    bookingId: string,
    input: { version: number; reason: string },
    meta: RequestMeta,
  ): R<BookingDto> {
    return this.write(actor, propertyId, bookingId, meta, {
      permission: 'booking:update',
      attendance: false,
      action: 'bookings.booking.rejected',
      event: BookingEvents.rejected,
      apply: (b, now) => rejectBooking(b, input.reason, now, input.version),
    });
  }

  /**
   * BKG-08 / BR-BKG-05: cancel by the consumer (own bookings only; others are 404) or by staff (booking:delete). The
   * refund is computed from the tiers stored on the booking and recorded. Idempotent (ADR-0007).
   */
  async cancel(
    actor: Actor,
    propertyId: string,
    bookingId: string,
    input: CancelBookingInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<BookingDto>> {
    const e = await enterBooking(this.d, actor, propertyId, 'booking:delete', meta, { type: 'booking', id: bookingId });
    if (!e.ok) return e;
    const scope = e.value;
    if (scope.own && input.propertyInitiated) return err(propertyInitiatedForbidden());
    const stored = await this.d.uow.storedIdempotency(
      { tenantId: scope.tenantId, propertyId },
      actor.userId,
      input.idempotency.key,
    );
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== input.idempotency.requestHash) {
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      }
      // OQ-297 (F11): a replay answers like the first answer, with the booking's Receivables ids as GET shows them.
      return answerAsRead(
        this.d,
        { tenantId: scope.tenantId, propertyId, userId: actor.userId, staff: !scope.own },
        ok({ status: stored.statusCode, body: stored.response as BookingDto, replayed: true }),
      );
    }
    const initiator: CancelInitiator = scope.own ? 'consumer' : input.propertyInitiated ? 'property' : 'staff';
    // B2: the member is resolved before the transaction opens, never inside it.
    const own = scope.own
      ? await this.d.members.memberIdForUser({ tenantId: scope.tenantId, propertyId, userId: actor.userId })
      : null;
    // R41 / OQ-314: a staff answer stores the deposit's release mode with it; the flag is read before the transaction opens.
    const releaseFlag = scope.own ? null : await this.d.flags.isEnabled(scope.tenantId, 'bkg.deposit_release');
    const cancelled = await auditDenialAfter(this.d, actor, 'booking:delete', scope, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, async (tx) =>
          ok(
            await idempotentWrite(
              tx.idempotency,
              {
                key: input.idempotency.key,
                tenantId: scope.tenantId,
                actorId: actor.userId,
                requestHash: input.idempotency.requestHash,
                now: this.d.clock.now(),
              },
              async () => {
                const body = must(
                  await this.applyWrite(tx, actor, propertyId, bookingId, scope, own, deny, meta, {
                    permission: 'booking:delete',
                    attendance: false,
                    action: 'bookings.booking.cancelled',
                    event: BookingEvents.cancelled,
                    apply: (b, now) =>
                      cancelBooking(b, { initiator, reason: input.reason, now, expectedVersion: input.version }),
                  }),
                );
                // R41 / OQ-314: stored with the first answer, so a replay answers it unchanged (ADR-0007); never to a member.
                return { status: 200, body: releaseFlag === null ? body : withDepositMode(body, releaseFlag) };
              },
            ),
          ),
        ),
      ),
    );
    // OQ-297 (F11): the answer carries the Receivables ids as GET does (their read runs after the transaction).
    // I6 slice 10 fix (R37, R38, R41): and the payment decision; to staff the stored release mode (read now only when none).
    return answerAsRead(
      this.d,
      { tenantId: scope.tenantId, propertyId, userId: actor.userId, staff: !scope.own },
      cancelled,
    );
  }

  /**
   * OQ-56 / BR-BKG-05 (I6 slice 5): what cancelling the booking now would refund, read-only. The booker (consumer) or the staff
   * roles that may cancel (`booking:delete`); staff may ask for a property-initiated cancellation (OQ-54), a consumer may not
   * (FORBIDDEN). Another member's booking, another property's or another tenant's is an audited 404 (BR-ACC-01). The parts come
   * from the pure function the cancellation records (`previewCancellation`) at the injected clock; a booking that could not be
   * cancelled now is INVALID_STATE. Nothing is written.
   */
  async cancellationPreview(
    actor: Actor,
    propertyId: string,
    bookingId: string,
    input: { readonly propertyInitiated: boolean },
    meta: RequestMeta,
  ): R<CancellationPreviewDto> {
    const e = await enterBooking(this.d, actor, propertyId, 'booking:delete', meta, { type: 'booking', id: bookingId });
    if (!e.ok) return e;
    const scope = e.value;
    if (scope.own && input.propertyInitiated) return err(propertyInitiatedForbidden());
    const own = scope.own
      ? await this.d.members.memberIdForUser({ tenantId: scope.tenantId, propertyId, userId: actor.userId })
      : null;
    const initiator: CancelInitiator = scope.own ? 'consumer' : input.propertyInitiated ? 'property' : 'staff';
    return auditDenialAfter(this.d, actor, 'booking:delete', scope, propertyId, meta, (deny) =>
      this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, async (tx) => {
        const b = await tx.bookings.get(bookingId);
        if (!b || (scope.own && (own === null || b.memberId !== own))) return deny({ type: 'booking', id: bookingId });
        const now = this.d.clock.now();
        const p = previewCancellation(b, { initiator, now });
        if (!p.ok) return err(p.error);
        return ok({
          bookingId: b.id,
          initiator,
          basis: p.value.basis,
          percent: p.value.percent,
          feeMinor: p.value.feeMinor.toString(),
          taxMinor: p.value.taxMinor.toString(),
          depositMinor: p.value.depositMinor.toString(),
          roundOffMinor: (p.value.roundOffMinor ?? 0n).toString(),
          totalMinor: p.value.totalMinor.toString(),
          currency: b.currency,
          asOf: now.toISOString(),
        });
      }),
    );
  }

  /** BKG-11: check-in of a confirmed booking (booking:update, flag bkg.attendance). */
  checkIn(actor: Actor, propertyId: string, bookingId: string, version: number, meta: RequestMeta): R<BookingDto> {
    return this.write(actor, propertyId, bookingId, meta, {
      permission: 'booking:update',
      attendance: true,
      action: 'bookings.booking.checked-in',
      event: BookingEvents.checkedIn,
      apply: (b, now) => checkInBooking(b, now, version),
    });
  }

  /** BKG-11: a checked-in booking completes (booking:update, flag bkg.attendance). */
  complete(actor: Actor, propertyId: string, bookingId: string, version: number, meta: RequestMeta): R<BookingDto> {
    return this.write(actor, propertyId, bookingId, meta, {
      permission: 'booking:update',
      attendance: true,
      action: 'bookings.booking.completed',
      event: BookingEvents.completed,
      apply: (b, now) => completeBooking(b, now, version),
    });
  }

  /** BKG-11: a confirmed booking that did not check in, once the property grace period has passed. */
  noShow(actor: Actor, propertyId: string, bookingId: string, version: number, meta: RequestMeta): R<BookingDto> {
    return this.write(actor, propertyId, bookingId, meta, {
      permission: 'booking:update',
      attendance: true,
      action: 'bookings.booking.no-show',
      event: BookingEvents.noShow,
      apply: (b, now, grace) => markNoShow(b, now, grace, version),
    });
  }

  /**
   * AMN-09: staff close an amenity for a period (amenity:update). The closure is a blackout; every held, pending or
   * confirmed booking that overlaps it is cancelled with reason `maintenance` and a full refund, one cancellation
   * event each, plus `bookings.amenity.closed.v1`. Idempotent (ADR-0007); the period must start in the future.
   */
  async close(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    input: ClosureInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<ClosureDto>> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    const scope = e.value;
    const stored = await this.d.uow.storedIdempotency(
      { tenantId: scope.tenantId, propertyId },
      actor.userId,
      input.idempotency.key,
    );
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== input.idempotency.requestHash) {
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      }
      return ok({ status: stored.statusCode, body: stored.response as ClosureDto, replayed: true });
    }
    const created = newBlackout({
      id: this.d.ids.next(),
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      reason: input.reason,
      closure: true,
    });
    if (!created.ok) return created;
    if (input.startsAt.getTime() <= this.d.clock.now().getTime()) {
      return err(
        domainError('VALIDATION_FAILED', 'Validation failed', [
          { field: 'startsAt', message: 'a closure must start in the future' },
        ]),
      );
    }
    const blackout = created.value;
    return auditDenialAfter(this.d, actor, 'amenity:update', scope, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, async (tx) =>
          ok(
            await idempotentWrite(
              tx.idempotency,
              {
                key: input.idempotency.key,
                tenantId: scope.tenantId,
                actorId: actor.userId,
                requestHash: input.idempotency.requestHash,
                now: this.d.clock.now(),
              },
              async () => {
                const body = must(await this.closeIn(tx, actor, propertyId, scope, amenityId, blackout, deny, meta));
                return { status: 201, body };
              },
            ),
          ),
        ),
      ),
    );
  }

  // ---------------- internals ----------------

  /** One lifecycle write in its own transaction (no idempotency: approvals and attendance create neither money nor bookings). */
  private async write(
    actor: Actor,
    propertyId: string,
    bookingId: string,
    meta: RequestMeta,
    spec: WriteSpec,
  ): R<BookingDto> {
    const e = await enterBooking(this.d, actor, propertyId, spec.permission, meta, { type: 'booking', id: bookingId });
    if (!e.ok) return e;
    const scope = e.value;
    if (scope.own && spec.permission === 'booking:update') {
      return err(
        domainError('FORBIDDEN', 'You do not have permission for this action', [{ permission: spec.permission }]),
      );
    }
    if (spec.attendance && !(await this.d.flags.isEnabled(scope.tenantId, 'bkg.attendance'))) {
      return err(
        domainError(AppErrorCodes.FEATURE_DISABLED, 'Attendance tracking is not enabled for this tenant', [
          { flag: 'bkg.attendance' },
        ]),
      );
    }
    // B2: the member is resolved before the transaction opens, never inside it.
    const own = scope.own
      ? await this.d.members.memberIdForUser({ tenantId: scope.tenantId, propertyId, userId: actor.userId })
      : null;
    const written = await auditDenialAfter(this.d, actor, spec.permission, scope, propertyId, meta, (deny) =>
      this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, (tx) =>
        this.applyWrite(tx, actor, propertyId, bookingId, scope, own, deny, meta, spec),
      ),
    );
    if (!written.ok) return written;
    // OQ-297 (F11): the Receivables ids as GET shows them, read after the transaction.
    // I6 slice 10 fix (R37, R38): and the payment decision and (to staff) the deposit's release mode, as GET shows them.
    return ok(
      await oneAsRead(
        this.d,
        { tenantId: scope.tenantId, propertyId, userId: actor.userId, staff: !scope.own },
        written.value,
      ),
    );
  }

  /**
   * The locked write: lock the row, check ownership (a consumer sees only its own member's bookings), apply the
   * transition, persist with the version check, void reminders when it leaves confirmed, and record audit and outbox.
   */
  private async applyWrite(
    tx: BookingsTx,
    actor: Actor,
    propertyId: string,
    bookingId: string,
    scope: BookingEntered,
    own: string | null,
    deny: Deny,
    meta: RequestMeta,
    spec: WriteSpec,
  ): R<BookingDto> {
    const b = await tx.bookings.get(bookingId, { forUpdate: true });
    if (!b || (scope.own && (own === null || b.memberId !== own))) {
      return deny({ type: 'booking', id: bookingId });
    }
    const now = this.d.clock.now();
    const settings = (await tx.settings.get()) ?? DEFAULT_BOOKING_SETTINGS;
    const moved = spec.apply(b, now, settings.graceMinutes);
    if (!moved.ok) return err(moved.error);
    const next = moved.value;
    if (!(await tx.bookings.update(next, b.version, now))) return err(versionConflict());

    if (b.status === 'pending_approval' && next.status === 'confirmed') {
      // BKG-10: an approved booking schedules its reminders, the same offsets as a booking confirmed at once.
      const reminders = settings.reminderOffsetsHours
        .map((offsetHours) => ({ offsetHours, dueAt: new Date(next.startsAt.getTime() - offsetHours * HOUR_MS) }))
        .filter((r) => r.dueAt.getTime() > now.getTime());
      if (reminders.length > 0) await tx.bookings.addReminders(next.id, reminders);
    }
    if (next.status !== 'confirmed') await tx.bookings.voidReminders(next.id, now);

    await tx.audit.record({
      ...auditBy(actor, meta),
      action: spec.action,
      entityType: 'booking',
      entityId: next.id,
      tenantId: scope.tenantId,
      propertyId,
      before: bookingAudit(b),
      after: bookingAudit(next),
    });
    // I6 slice 4 (AMN-04, ADR-0006 step 5): a paid booking's approval carries the charge facts Receivables settles from, with the
    // account of the payment (or credit) that put it in pending approval.
    const paid =
      spec.event === BookingEvents.approved && next.charge
        ? (await tx.payments.ofBooking(next.id)).find((r) => r.outcome === 'pending_approval')
        : undefined;
    await tx.outbox.append({
      type: spec.event,
      tenantId: scope.tenantId,
      propertyId,
      aggregateId: next.id,
      payload: {
        ...lifecyclePayload(next),
        ...(paid ? chargeFacts(next, paid.accountId) : {}),
        // Fix F2 (OQ-212): a cancellation names the status it left (Receivables releases only before confirmation).
        // I6 slice 5 (BR-BKG-05): and the refund split of a paid booking.
        ...(spec.event === BookingEvents.cancelled ? { ...refundSplitPayload(next), previousStatus: b.status } : {}),
      },
    });
    // I6 slice 5 (BR-BKG-05, BKG-07, OQ-210): the refund of a paid booking leaves in the same transaction.
    if (spec.event === BookingEvents.cancelled && next.cancelInitiator)
      await appendRefundDue(tx, next, { initiator: next.cancelInitiator, previousStatus: b.status }, this.d.monitor);
    if (spec.event === BookingEvents.rejected)
      await appendRefundDue(tx, next, { initiator: 'staff', previousStatus: b.status }, this.d.monitor);
    // OQ-297 (F11): the answer shows the deposit as GET does (one batched read in this transaction; the reason to staff only).
    const deposit = (await depositsOf(tx.deposits, [next])).get(next.id) ?? null;
    return ok(withDeposit(toBookingDto(next, { staff: !scope.own }), next, deposit, !scope.own));
  }

  /**
   * AMN-09 body of the closure. Lock the amenity (the same first lock as booking creation), lock the overlapping
   * blocking bookings, insert the closure blackout, then cancel each booking with a full refund and its own event.
   */
  private async closeIn(
    tx: BookingsTx,
    actor: Actor,
    propertyId: string,
    scope: Entered,
    amenityId: string,
    blackout: Blackout,
    deny: Deny,
    meta: RequestMeta,
  ): R<ClosureDto> {
    const amenity = await tx.amenities.get(amenityId, { forUpdate: true });
    if (!amenity) return deny({ type: 'amenity', id: amenityId });
    const now = this.d.clock.now();
    const affected = await tx.bookings.lockClosableOverlapping(amenityId, blackout.startsAt, blackout.endsAt);
    await tx.blackouts.insert(amenityId, blackout);

    const cancelledIds: string[] = [];
    for (const b of affected) {
      const cancelled = cancelBooking(b, {
        initiator: 'property',
        reason: 'maintenance',
        now,
        expectedVersion: b.version,
      });
      if (!cancelled.ok) return err(cancelled.error);
      const next = cancelled.value;
      if (!(await tx.bookings.update(next, b.version, now))) return err(versionConflict());
      await tx.bookings.voidReminders(next.id, now);
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.booking.cancelled',
        entityType: 'booking',
        entityId: next.id,
        tenantId: scope.tenantId,
        propertyId,
        before: bookingAudit(b),
        after: bookingAudit(next),
      });
      await tx.outbox.append({
        type: BookingEvents.cancelled,
        tenantId: scope.tenantId,
        propertyId,
        aggregateId: next.id,
        // Fix F2 (OQ-212): the status it left; I6 slice 5 (BR-BKG-05): the refund split of a paid booking.
        payload: { ...lifecyclePayload(next), ...refundSplitPayload(next), previousStatus: b.status },
      });
      // AMN-09 (I6 slice 5): a paid booking's 100% refund is due, in the closure's transaction.
      await appendRefundDue(tx, next, { initiator: 'property', previousStatus: b.status }, this.d.monitor);
      cancelledIds.push(next.id);
    }

    await tx.audit.record({
      ...auditBy(actor, meta),
      action: 'bookings.amenity.closed',
      entityType: 'amenity_blackout',
      entityId: blackout.id,
      tenantId: scope.tenantId,
      propertyId,
      after: {
        amenityId,
        startsAt: blackout.startsAt.toISOString(),
        endsAt: blackout.endsAt.toISOString(),
        cancelledCount: cancelledIds.length,
      },
    });
    await tx.outbox.append({
      type: BookingEvents.amenityClosed,
      tenantId: scope.tenantId,
      propertyId,
      aggregateId: blackout.id,
      payload: {
        amenityId,
        blackoutId: blackout.id,
        startsAt: blackout.startsAt.toISOString(),
        endsAt: blackout.endsAt.toISOString(),
        cancelledBookingIds: cancelledIds,
      },
    });
    return ok({
      blackout: {
        id: blackout.id,
        startsAt: blackout.startsAt.toISOString(),
        endsAt: blackout.endsAt.toISOString(),
        reason: blackout.reason,
        closure: true,
      },
      cancelledBookingIds: cancelledIds,
    });
  }
}
