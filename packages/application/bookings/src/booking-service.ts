import {
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  must,
  type IdempotentResponse,
  type Page,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  BookingErrorCodes,
  chargeQuote,
  checkAcceptedTerms,
  checkBookingLimits,
  computeAvailability,
  createBooking,
  decideSlotAvailability,
  defaultPriceTable,
  DEFAULT_BOOKING_SETTINGS,
  DEFAULT_CANCELLATION_TIERS,
  defaulterOverrideReason,
  PAYMENT_OPTIONS,
  quoteBooking,
  selectSlots,
  slotGrid,
  zonedInstant,
  type Amenity,
  type Booking,
  type BookingChargeSnapshot,
  type BookingState,
  type HoldPayment,
  type OccupancyType,
  type PaymentOption,
  type Quote,
} from '@propsquare/domain-bookings';
import {
  addDays,
  domainError,
  err,
  isUuid,
  localDateInZone,
  ok,
  type Actor,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enterBooking, notFoundAudited, type BookingEntered, type Deny } from './access';
import { BookingEvents, bookingPayload } from './events';
import { bookingAudit } from './booking-audit';
import { recordHoldExpiry } from './hold-expiry';
import { toBookingDto, type BookingDto } from './dto';
import { depositsOf, withDeposit } from './deposit-release';
import { withPaymentRefs } from './payment-refs';
import { withDepositMode, withPaymentDecision } from './read-decision';
import type { BookingListFilter, BookingsDeps, BookingsTx, R, StaffOfflineDetails } from './ports';
import { StaffBookingSettlement, isStaffSettled, isStoredStaffRefusal, storedRefusalError } from './staff-booking';
import { billingDisabled, billingEnabled, priceSelection, reportInvariant } from './quote-charge';
import { decideDefaulter, readStanding, type StandingRead } from './defaulter-check';

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;

/**
 * I6 slice 2 (BKG-02, OQ-208): a paid selection priced by Receivables before the booking transaction opens, with the rule
 * head, fee and deposit it was priced for. Null when the pre-read found nothing to price (free, missing, hidden or not
 * bookable): the transaction then decides as in I3.
 *
 * Fix F4 (architect m3): the outcome is the snapshot or the refusal (422 BOOKING_CHARGE_NOT_POSTABLE, or 403
 * MODULE_DISABLED when billing is disabled, F2). A refusal is raised only inside the transaction after the slot decisions,
 * the quote's order; the transaction then aborts and nothing is written.
 */
interface PrePriced {
  readonly chargeHeadId: string | null;
  readonly feeMinor: bigint;
  readonly depositMinor: bigint;
  /** I6 slice 3 (OQ-230, OQ-235): the property-local day the charge was priced on, stored with the hold as `priced_on`. */
  readonly pricedOn: LocalDate;
  readonly outcome: Result<BookingChargeSnapshot, DomainError>;
}

/** Who books, resolved before the transaction (AMN-05, BKG-06). */
interface Booker {
  readonly memberId: string;
  readonly occupancy: { readonly type: OccupancyType; readonly isPrimary: boolean } | null;
}

export interface CreateBookingInput {
  readonly amenityId: string;
  /** Consecutive slot starts (BKG-01). Validated against the grid. */
  readonly startsAt: readonly Date[];
  readonly headCount: number;
  /** Required in a property with units (BR-BKG-04); the member must hold an active occupancy of it. */
  readonly unitId: string | null;
  /** Staff only: the member the booking is made for (BKG-06). Consumers book for their own member. */
  readonly memberId: string | null;
  /** BKG-02: the terms hash the consumer saw in the quote. */
  readonly acceptedTermsHash: string | null;
  /**
   * I6 slice 3 (BKG-04): how a paid selection is paid. `online` (a consumer) opens a hold; absent or another option keeps the
   * interim 422 PAID_BOOKING_NOT_AVAILABLE until its slice (OQ-40). A free selection takes none.
   */
  readonly paymentOption?: PaymentOption | null;
  /**
   * I6 slice 6 (BKG-06, OQ-214): staff naming `offline` give the money taken: the mode, the amount (the booking total, no part
   * payment), the property-local day it was received and an optional reference and bank. Refused with any other option.
   */
  readonly offline?: (StaffOfflineDetails & { readonly amountMinor: bigint }) | null;
  /**
   * I6 slice 7 (BR-BKG-06, OQ-219): staff only: the reason to override the defaulter block (trimmed, 1 to 300 characters). Stored
   * on the booking and audited only when the block applied; ignored otherwise. A consumer naming it is 403 FORBIDDEN.
   */
  readonly defaulterOverrideReason?: string | null;
  /** ADR-0007: the Idempotency-Key and the request hash computed by presentation. */
  readonly idempotency: { readonly key: string; readonly requestHash: string };
}

export interface BookingListQuery {
  readonly amenityId?: string | undefined;
  readonly memberId?: string | undefined;
  readonly statuses?: readonly BookingState[] | undefined;
  /** Property-local date range, both inclusive (the calendar and daily list of BKG-09). */
  readonly from?: LocalDate | undefined;
  readonly to?: LocalDate | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface MyBookingsQuery {
  readonly propertyId?: string | undefined;
  readonly when: 'upcoming' | 'past';
  readonly limit: number;
  readonly cursor?: string | undefined;
}

/**
 * BKG-03..09 booking core for slice 3: creation (insert transaction of ADR-0007 and I3 plan), reads and lists.
 * Lifecycle actions (approve, reject, cancel, attendance) arrive in slice 4.
 */
export class BookingService {
  constructor(private readonly d: BookingsDeps) {}

  /**
   * BKG-03 / BKG-05 / BKG-06: create a booking. Runs in one transaction under the idempotency ledger (a replay
   * returns the first response and changes nothing). Order (I3 plan, ADR-0007): claim the key, lock the amenity,
   * expire lapsed holds, take the unit and member advisory locks in ascending order, then check eligibility,
   * terms, availability and limits, and insert with audit, outbox and reminders.
   */
  async create(
    actor: Actor,
    propertyId: string,
    input: CreateBookingInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<BookingDto>> {
    const e = await enterBooking(this.d, actor, propertyId, 'booking:create', meta, { type: 'booking' });
    if (!e.ok) return e;
    const scope = e.value;

    // A repeated key answers with the first response before any other check (ADR-0007).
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
      return this.answerStored(actor, scope, propertyId, input, meta, stored.statusCode, stored.response);
    }
    if (!input.acceptedTermsHash) {
      return err(domainError(BookingErrorCodes.TERMS_NOT_ACCEPTED, 'The booking terms must be accepted first'));
    }
    if (input.paymentOption != null && !(PAYMENT_OPTIONS as readonly string[]).includes(input.paymentOption))
      return err(validation('paymentOption', `must be one of ${PAYMENT_OPTIONS.join(', ')}`));
    // I6 slice 6 (BKG-06, OQ-214): offline details go with staff naming `offline`, and staff naming it give them.
    const offline = input.offline ?? null;
    if (offline !== null && input.paymentOption !== 'offline')
      return err(validation('offline', 'only with paymentOption offline'));
    if (!scope.own && input.paymentOption === 'offline' && offline === null)
      return err(validation('offline', 'required with paymentOption offline: the mode, amount and received date'));
    // I6 slice 7 (OQ-219): only staff override the defaulter block; the reason is the domain's value object.
    let overrideReason: string | null = null;
    if (input.defaulterOverrideReason != null) {
      if (scope.own) return err(overrideForbidden());
      const reason = defaulterOverrideReason(input.defaulterOverrideReason);
      if (!reason.ok) return reason;
      overrideReason = reason.value;
    }
    if (scope.hasUnits && input.unitId === null) return err(validation('unitId', 'required in a property with units'));
    if (input.unitId !== null && !isUuid(input.unitId)) return err(validation('unitId', 'must be a UUID or null'));

    // Cross-context reads run before the booking transaction opens, so no pool connection is waited on while the
    // amenity lock is held (residency answers in its own transaction, ADR-0005).
    const booker = await this.resolveBooker(actor, scope, propertyId, input, meta);
    if (!booker.ok) return booker;
    // I6 slice 2 (OQ-208, charge snapshot section): a paid selection is priced by Receivables before the booking
    // transaction opens (no Receivables call while the amenity lock is held). F4: a refusal (422 BOOKING_CHARGE_NOT_POSTABLE,
    // or 403 MODULE_DISABLED with billing disabled) is raised in the transaction after the slot decisions, which then
    // aborts; only an internal invariant (F6) is answered here.
    const pre = await this.prePrice(actor, scope, propertyId, input);
    if (!pre.ok) return pre;
    const prePriced = pre.value.priced;
    // I6 slice 7 (BR-BKG-06, OQ-20, OQ-219, ADR-0005): when the amenity's block is on, the booking account's standing is read once,
    // outside every bookings transaction, on the property day of the injected clock; the decision is taken under the amenity lock.
    // A consumer naming a unit they do not occupy is not asked about (the transaction answers NOT_ELIGIBLE first).
    // Fix F12 (OQ-289, R31): while billing is off for the property the block does not apply: no standing read, no refusal, no
    // override. Billing is read here, outside the transaction, only when the amenity's block is on (a block turned on after this
    // read is decided as unavailable, F10).
    const billingOn = pre.value.blockDefaulters ? await billingEnabled(this.d, scope.tenantId, propertyId) : true;
    const standing: StandingRead =
      pre.value.blockDefaulters && billingOn && (input.unitId === null || booker.value.occupancy !== null)
        ? await readStanding(
            this.d,
            { tenantId: scope.tenantId, propertyId },
            input.unitId !== null ? { kind: 'unit', id: input.unitId } : { kind: 'member', id: booker.value.memberId },
            localDateInZone(this.d.clock.now(), scope.timezone),
            { amenityId: input.amenityId, operation: 'create' },
          )
        : { kind: 'skipped' };
    // I6 slice 6 (BKG-06, OQ-214): staff offline money is checked before any hold: the whole total (no part payment), and a
    // payment Receivables would send for approval is refused (422 BOOKING_PAYMENT_NEEDS_APPROVAL); nothing is written.
    if (!scope.own && offline !== null && prePriced?.outcome.ok) {
      const totalMinor = prePriced.outcome.value.totalMinor;
      if (offline.amountMinor !== totalMinor)
        return err(validation('offline.amount', `must equal the booking total (${totalMinor} paise); no part payment`));
      const plan = await this.staffSettlement().plan(actor, scope, propertyId, totalMinor, offline);
      if (!plan.ok) return plan;
    }

    const created = await auditDenialAfter(this.d, actor, 'booking:create', scope, propertyId, meta, (deny) =>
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
                const booking = must(
                  await this.book(tx, actor, propertyId, scope, input, booker.value, prePriced, meta, deny, {
                    standing,
                    reason: overrideReason,
                    billingOn,
                  }),
                );
                // OQ-219: staff answers (and their stored replays) show an override reason; a consumer's never do.
                return { status: 201, body: toBookingDto(booking, { staff: !scope.own }) };
              },
            ),
          ),
        ),
      ),
    );
    if (!created.ok) return created;
    // Fix F6 (architect m1): a concurrent request with the same key waited for the first one's hold and replays it here; it is
    // answered exactly as a stored replay (a staff hold resumes its settlement, never answers `held`).
    if (created.value.replayed)
      return this.answerStored(actor, scope, propertyId, input, meta, created.value.status, created.value.body);
    // I6 slice 6 (BKG-06): a staff offline or add-to-invoice hold goes on to Receivables and the decision (ADR-0006).
    if (isStaffSettled(created.value.body))
      return this.staffSettlement().settle(actor, scope, propertyId, created.value.body.id, input, meta, {
        status: created.value.status,
        replayed: false,
      });
    return ok({
      ...created.value,
      body: (await this.withRefs(scope.tenantId, propertyId, [created.value.body]))[0]!,
    });
  }

  /**
   * ADR-0007 (I6 slice 6 fix F1, F6): the answer a key already holds. A staff refusal stored after the hold is answered again (the
   * same code and details; Receivables is not asked). A staff offline or add-to-invoice booking whose key still holds the hold's
   * body (a crash after the hold, or a racing request) resumes its settlement; every step after the hold is idempotent per
   * booking, so the same key never takes a second payment or charge, and the final answer is then stored. Any other first answer
   * is returned as stored; a paid booking stored before its payment references were read gains them (contract-tester G4).
   */
  private async answerStored(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    input: CreateBookingInput,
    meta: RequestMeta,
    status: number,
    response: unknown,
  ): R<IdempotentResponse<BookingDto>> {
    if (isStoredStaffRefusal(response)) return err(storedRefusalError(response));
    const first = response as BookingDto;
    if (isStaffSettled(first) && first.status === 'held')
      return this.staffSettlement().settle(actor, scope, propertyId, first.id, input, meta, { status, replayed: true });
    const body =
      first.paymentOption != null && first.paymentRefs === undefined
        ? (await this.withRefs(scope.tenantId, propertyId, [first]))[0]!
        : first;
    return ok({ status, body, replayed: true });
  }

  private staffSettlement(): StaffBookingSettlement {
    return new StaffBookingSettlement(this.d);
  }

  /**
   * I6 slice 6 (BKG-06, API-08): the Receivables ids of the paid bookings among `dtos` (its published read, batched, may be
   * stale); free bookings and a read without the query are answered as they are.
   */
  private async withRefs(tenantId: string, propertyId: string, dtos: readonly BookingDto[]): Promise<BookingDto[]> {
    return withPaymentRefs(this.d, tenantId, propertyId, dtos);
  }

  /** BKG-09 / BR-ACC-01: one booking. A consumer sees only the bookings of its own member (others: 404). */
  async get(actor: Actor, propertyId: string, bookingId: string, meta: RequestMeta): R<BookingDto> {
    return this.readOne(actor, propertyId, bookingId, meta, false);
  }

  /** BKG-09: bookings of a property. Consumers see their own only; staff may narrow by amenity, member, status and dates. */
  async list(actor: Actor, propertyId: string, q: BookingListQuery, meta: RequestMeta): R<Page<BookingDto>> {
    const e = await enterBooking(this.d, actor, propertyId, 'booking:read', meta, { type: 'booking' });
    if (!e.ok) return e;
    const zone = e.value.timezone;
    if (q.from && q.to && q.to < q.from) return err(validation('to', 'must not be before from'));
    const ownMember = e.value.own
      ? await this.d.members.memberIdForUser({ tenantId: e.value.tenantId, propertyId, userId: actor.userId })
      : null;
    if (e.value.own && ownMember === null) return ok({ items: [], nextCursor: null });
    const filter: BookingListFilter = {
      amenityId: q.amenityId,
      memberId: e.value.own ? (ownMember ?? undefined) : q.memberId,
      statuses: q.statuses,
      startsFrom: q.from ? zonedInstant(q.from, 0, zone) : undefined,
      startsBefore: q.to ? zonedInstant(addDays(q.to, 1), 0, zone) : undefined,
      order: 'asc',
    };
    return this.readPage(e.value, propertyId, actor, filter, q.limit, q.cursor, !e.value.own);
  }

  /** BKG-09: the signed-in consumer's upcoming or past bookings in one property (`/me/bookings`). */
  async listMine(actor: Actor, q: MyBookingsQuery, meta: RequestMeta): R<Page<BookingDto>> {
    const propertyId = q.propertyId ?? actor.activePropertyId;
    if (!propertyId) return err(validation('propertyId', 'choose a property, or sign in to one'));
    const e = await enterBooking(this.d, actor, propertyId, 'booking:read', meta, { type: 'booking' });
    if (!e.ok) return e;
    const memberId = await this.d.members.memberIdForUser({
      tenantId: e.value.tenantId,
      propertyId,
      userId: actor.userId,
    });
    if (memberId === null) return ok({ items: [], nextCursor: null });
    const now = this.d.clock.now();
    const filter: BookingListFilter =
      q.when === 'upcoming'
        ? { memberId, endsAfter: now, order: 'asc' }
        : { memberId, endsOnOrBefore: now, order: 'desc' };
    return this.readPage(e.value, propertyId, actor, filter, q.limit, q.cursor, false);
  }

  /** BKG-09: one of the signed-in consumer's bookings in a property; anything else is 404. */
  async getMine(actor: Actor, propertyId: string, bookingId: string, meta: RequestMeta): R<BookingDto> {
    return this.readOne(actor, propertyId, bookingId, meta, true);
  }

  // ---------------- internals ----------------

  /**
   * Who books and whether the member may (AMN-05, MEM-09): a consumer books for its own member, staff name the member
   * (BKG-06). Runs before the transaction; the occupancy type is checked against the amenity inside it.
   */
  private async resolveBooker(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    input: CreateBookingInput,
    meta: RequestMeta,
  ): R<Booker> {
    const tenantId = scope.tenantId;
    let memberId: string;
    if (scope.own) {
      const own = await this.d.members.memberIdForUser({ tenantId, propertyId, userId: actor.userId });
      if (own === null)
        return err(domainError('NOT_ELIGIBLE', 'Only residents of this property can book its amenities'));
      if (input.memberId !== null && input.memberId !== own) {
        return notFoundAudited(
          this.d,
          actor,
          'booking:create',
          scope,
          propertyId,
          { type: 'member', id: input.memberId },
          meta,
        );
      }
      memberId = own;
    } else {
      if (input.memberId === null || !isUuid(input.memberId))
        return err(validation('memberId', 'staff bookings name the member'));
      memberId = input.memberId;
    }
    if (input.startsAt.length === 0) return err(validation('startsAt', 'select at least one slot'));
    const days = [...new Set(input.startsAt.map((s) => localDateInZone(s, scope.timezone)))];
    const eligibility = await this.d.members.bookingEligibility({
      tenantId,
      propertyId,
      memberId,
      unitId: input.unitId,
      onDate: days[0]!,
    });
    if (!eligibility)
      return notFoundAudited(
        this.d,
        actor,
        'booking:create',
        scope,
        propertyId,
        { type: 'member', id: memberId },
        meta,
      );
    if (eligibility.memberStatus !== 'active')
      return err(domainError('NOT_ELIGIBLE', 'Only active members can book amenities'));
    return ok({ memberId, occupancy: eligibility.occupancy });
  }

  /** The booking transaction body (runs inside the idempotent write). Failures are returned, then aborted by the caller. */
  private async book(
    tx: BookingsTx,
    actor: Actor,
    propertyId: string,
    scope: BookingEntered,
    input: CreateBookingInput,
    booker: Booker,
    prePriced: PrePriced | null,
    meta: RequestMeta,
    deny: Deny,
    defaulter: { readonly standing: StandingRead; readonly reason: string | null; readonly billingOn: boolean },
  ): R<Booking> {
    const tenantId = scope.tenantId;
    const zone = scope.timezone;
    const amenityId = input.amenityId;
    const memberId = booker.memberId;

    // 1. Lock the amenity row: serialises shared-capacity checks and the expiry below for this amenity (ADR-0007).
    const amenity = await tx.amenities.get(amenityId, { forUpdate: true });
    if (!amenity || (scope.own && amenity.status === 'hidden')) {
      return deny({ type: 'amenity', id: amenityId });
    }
    // Fix F9 (architect m7): the clock is read once the lock is held, so a hold that lapsed while this request waited for the
    // lock is expired below and its slot is free; every decision of this transaction uses this one reading.
    const now = this.d.clock.now();

    // 2. Expire lapsed holds for this amenity (BKG-04), so they do not block the insert below.
    // m5: each expired hold is audited and announced in this transaction, as the sweep does.
    for (const expired of await tx.bookings.expireStaleHolds(amenityId, now)) {
      await recordHoldExpiry(tx, this.d.ids, expired);
    }

    // 3. Advisory locks for the member and the unit, ascending, so concurrent bookings of one member or unit serialise
    //    their limit checks (BR-BKG-04). The key order is fixed to avoid deadlocks.
    await tx.bookings.lock(
      [`${tenantId}:member:${memberId}`, ...(input.unitId ? [`${tenantId}:unit:${input.unitId}`] : [])].sort(),
    );

    // 4. The occupancy type must be one the amenity admits (AMN-05).
    if (input.unitId !== null) {
      if (!booker.occupancy) return err(domainError('NOT_ELIGIBLE', 'The member has no active occupancy of this unit'));
      if (!amenity.eligibility.occupancyTypes.includes(booker.occupancy.type)) {
        return err(domainError('NOT_ELIGIBLE', 'This amenity is not open to the occupancy type of the unit'));
      }
    }
    const days = [...new Set(input.startsAt.map((s) => localDateInZone(s, zone)))];

    // 6. Availability and quote, recomputed on the server (API-04).
    if (amenity.status !== 'active') {
      return err(
        domainError('SLOT_UNAVAILABLE', 'The selected slot is not available', [
          { reason: amenity.status === 'under_maintenance' ? 'maintenance' : 'not_bookable' },
        ]),
      );
    }
    const ctx = await this.loadTerms(tx, amenity);
    const grid = slotGrid(days, ctx.windows, amenity.slotMinutes, amenity.bufferMinutes, zone);
    const picked = selectSlots(grid, input.startsAt);
    if (!picked.ok) return picked;
    const slots = picked.value;
    const first = slots[0]!;
    const last = slots[slots.length - 1]!;
    const bookings = await tx.bookings.overlapping(amenityId, first.startsAt, last.blockedUntil);
    const views = computeAvailability({
      slots,
      now,
      zone,
      mode: amenity.mode,
      capacity: amenity.capacity,
      status: amenity.status,
      limits: amenity.limits,
      blackouts: ctx.blackouts,
      bookings,
    });
    const quoted = quoteBooking({
      amenity: {
        id: amenity.id,
        mode: amenity.mode,
        capacity: amenity.capacity,
        slotMinutes: amenity.slotMinutes,
        rulesText: amenity.rulesText,
      },
      prices: ctx.prices,
      policy: ctx.policy,
      slots,
      headCount: input.headCount,
      zone,
    });
    if (!quoted.ok) return quoted;
    // Slot decisions first: a slot outside the window or taken is reported as such, whatever the terms say.
    const decided = decideSlotAvailability(views, { mode: amenity.mode, headCount: input.headCount });
    if (!decided.ok) return decided;
    // BKG-02 (I6 slice 2): a paid quote's terms are v2, over the charge priced before this transaction; the price must be
    // the one of this quote (same rule head, fee and deposit), or the terms changed since. A free quote keeps terms v1.
    let snapshot: BookingChargeSnapshot | null = null;
    if (quoted.value.requiresPayment) {
      if (
        prePriced === null ||
        prePriced.chargeHeadId !== (ctx.prices.chargeHeadId ?? null) ||
        prePriced.feeMinor !== quoted.value.feeMinor ||
        prePriced.depositMinor !== quoted.value.depositMinor
      )
        return err(termsChanged());
      // F4: the price refusal (or billing disabled, F2) comes after the slot decisions above, as in the quote.
      if (!prePriced.outcome.ok) return prePriced.outcome;
      snapshot = prePriced.outcome.value;
    }
    const charged = chargeQuote(quoted.value, snapshot);
    if (!charged.ok) return err(reportInvariant(this.d, { tenantId, propertyId }, amenityId, charged.error));
    const termsHash = this.d.digest.sha256Hex(charged.value.canonicalTerms);
    const terms = checkAcceptedTerms(input.acceptedTermsHash, termsHash);
    if (!terms.ok) return terms;

    // 7. Limits (BR-BKG-04, AMN-06): per unit, per member and weekly hours, counted under the locks above.
    const usage = await tx.bookings.limitUsage({
      unitId: input.unitId,
      memberId,
      now,
      zone,
      window: { from: new Date(first.startsAt.getTime() - WEEK_MS), to: new Date(last.endsAt.getTime() + WEEK_MS) },
    });
    const limits = checkBookingLimits({
      limits: amenity.limits,
      zone,
      unitId: input.unitId,
      requested: slots.map((s) => ({ startsAt: s.startsAt, endsAt: s.endsAt })),
      usage,
    });
    if (!limits.ok) return limits;

    // 7b. BR-BKG-06 / OQ-219: the defaulter block, with the amenity as locked now and the standing read before the transaction.
    //     Refused (nothing written) unless staff override with a reason, which is then stored and audited below.
    const override = decideDefaulter(amenity, defaulter.standing, defaulter.reason, defaulter.billingOn);
    if (!override.ok) return override;

    // 8. The booking (BKG-03, BR-BKG-08 snapshot). I6 slice 3 (BKG-04): a consumer's online paid selection is held until the
    //    injected clock plus the stored hold minutes, with the snapshot priced before this transaction; every other option is
    //    still refused (OQ-40).
    const settings = (await tx.settings.get()) ?? DEFAULT_BOOKING_SETTINGS;
    const payment: HoldPayment | null =
      input.paymentOption != null
        ? {
            option: input.paymentOption,
            charge: snapshot,
            pricedOn: prePriced?.pricedOn ?? null,
            now,
            holdMinutes: settings.holdMinutes,
          }
        : null;
    const created = createBooking({
      id: this.d.ids.next(),
      tenantId,
      propertyId,
      amenityId,
      unitId: input.unitId,
      memberId,
      startsAt: first.startsAt,
      endsAt: last.endsAt,
      blockedUntil: last.blockedUntil,
      headCount: input.headCount,
      exclusive: amenity.mode === 'exclusive',
      approvalMode: amenity.approvalMode,
      feeMinor: charged.value.feeMinor,
      taxMinor: charged.value.taxMinor,
      depositMinor: charged.value.depositMinor,
      // F8: the interim paid refusal states the snapshot total (round-off included).
      totalMinor: charged.value.totalMinor,
      currency: charged.value.currency,
      termsHash,
      canonicalTerms: charged.value.canonicalTerms,
      amenitySnapshot: {
        mode: amenity.mode,
        slotMinutes: amenity.slotMinutes,
        bufferMinutes: amenity.bufferMinutes,
        approvalMode: amenity.approvalMode,
      },
      cancellationTiers: ctx.policy,
      createdByKind: scope.own ? 'consumer' : 'staff',
      payment,
      defaulterOverrideReason: override.value ? defaulter.reason : null,
    });
    if (!created.ok) return created;
    const booking = created.value;

    // 9. Insert (BR-BKG-01: the exclusion constraint decides a race that got past the locks), reminders when confirmed
    //    (BKG-10), audit and outbox, all in this transaction (ADR-0006, ADR-0007).
    await tx.bookings.insert(booking);
    if (booking.status === 'confirmed') {
      const reminders = settings.reminderOffsetsHours
        .map((offsetHours) => ({ offsetHours, dueAt: new Date(booking.startsAt.getTime() - offsetHours * HOUR_MS) }))
        .filter((r) => r.dueAt.getTime() > now.getTime());
      if (reminders.length > 0) await tx.bookings.addReminders(booking.id, reminders);
    }
    await tx.audit.record({
      ...auditBy(actor, meta),
      action: 'bookings.booking.created',
      entityType: 'booking',
      entityId: booking.id,
      tenantId,
      propertyId,
      after: bookingAudit(booking),
    });
    // OQ-219: the accepted override, audited with the actor, the request, the account and the days overdue. Fix F1 (CLAUDE.md
    // section 11, ADR-0014, OQ-16): the reason is free text, so the audit row keeps its length in code points, never its words
    // (as credit.ts and its siblings do); the words live only on the booking and never reach a log line or an event.
    if (override.value) {
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.booking.defaulter_override',
        entityType: 'booking',
        entityId: booking.id,
        tenantId,
        propertyId,
        after: { ...override.value, reasonLength: [...(booking.defaulterOverrideReason ?? '')].length },
      });
    }
    await tx.outbox.append({
      type: BookingEvents.created,
      tenantId,
      propertyId,
      aggregateId: booking.id,
      payload: bookingPayload(booking),
    });
    // ADR-0006 step 1: a hold is announced as created only; it confirms (or waits for approval) on its payment (slice 4).
    if (booking.status !== 'held') {
      await tx.outbox.append({
        type: booking.status === 'confirmed' ? BookingEvents.confirmed : BookingEvents.pendingApproval,
        tenantId,
        propertyId,
        aggregateId: booking.id,
        payload: bookingPayload(booking),
      });
    }
    return ok(booking);
  }

  /**
   * I6 slice 2 (BKG-02, OQ-208, OQ-230): the charge of the requested selection, priced before the booking transaction. A
   * short read transaction computes the domain quote (the transaction below recomputes it under the amenity lock and
   * compares); anything it cannot quote is left to that transaction, which answers as in I3. A paid selection is priced by
   * Receivables on the property-local day of the request, outside every bookings transaction.
   */
  private async prePrice(
    actor: Actor,
    scope: BookingEntered,
    propertyId: string,
    input: CreateBookingInput,
  ): R<{ readonly priced: PrePriced | null; readonly blockDefaulters: boolean }> {
    const zone = scope.timezone;
    // I6 slice 7 (BR-BKG-06): the same read says whether the amenity's defaulter block is on (decided again under the lock).
    let blockDefaulters = false;
    const read = await this.d.uow.run({ tenantId: scope.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const amenity = await tx.amenities.get(input.amenityId);
      if (amenity && !(scope.own && amenity.status === 'hidden')) blockDefaulters = amenity.eligibility.blockDefaulters;
      if (!amenity || amenity.status !== 'active') return null;
      const ctx = await this.loadTerms(tx, amenity);
      const days = [...new Set(input.startsAt.map((s) => localDateInZone(s, zone)))];
      const picked = selectSlots(
        slotGrid(days, ctx.windows, amenity.slotMinutes, amenity.bufferMinutes, zone),
        input.startsAt,
      );
      if (!picked.ok) return null;
      const quoted = quoteBooking({
        amenity: {
          id: amenity.id,
          mode: amenity.mode,
          capacity: amenity.capacity,
          slotMinutes: amenity.slotMinutes,
          rulesText: amenity.rulesText,
        },
        prices: ctx.prices,
        policy: ctx.policy,
        slots: picked.value,
        headCount: input.headCount,
        zone,
      });
      if (!quoted.ok || !quoted.value.requiresPayment) return null;
      return { quote: quoted.value, chargeHeadId: ctx.prices.chargeHeadId ?? null };
    });
    const priced = await this.priceRead(scope, propertyId, read);
    if (!priced.ok) return priced;
    return ok({ priced: priced.value, blockDefaulters });
  }

  /** I6 slice 2: prices a paid selection read by prePrice (null when there is nothing to price). */
  private async priceRead(
    scope: BookingEntered,
    propertyId: string,
    read: { readonly quote: Quote; readonly chargeHeadId: string | null } | null,
  ): R<PrePriced | null> {
    const zone = scope.timezone;
    if (read === null) return ok(null);
    const priced = {
      chargeHeadId: read.chargeHeadId,
      feeMinor: read.quote.feeMinor,
      depositMinor: read.quote.depositMinor,
    };
    // F2 (owner R12): with billing disabled a paid selection is never priced; the refusal waits for the slot decisions.
    // OQ-230: the property-local day of the request, priced on and stored with the hold (OQ-235).
    const pricedOn = localDateInZone(this.d.clock.now(), zone);
    if (!(await billingEnabled(this.d, scope.tenantId, propertyId)))
      return ok({ ...priced, pricedOn, outcome: err(billingDisabled()) });
    const snapshot = await priceSelection(
      this.d,
      { tenantId: scope.tenantId, propertyId, timezone: zone },
      read.quote,
      read.chargeHeadId,
      pricedOn,
    );
    // F6: an internal invariant is answered at once (already counted and alerted); it is no decision about the slots.
    if (!snapshot.ok && snapshot.error.code === BookingErrorCodes.BOOKING_CHARGE_INVARIANT) return snapshot;
    if (snapshot.ok && snapshot.value === null) return ok(null);
    return ok({
      ...priced,
      pricedOn,
      outcome: snapshot.ok ? ok(snapshot.value!) : err(snapshot.error),
    });
  }

  /** The prices, policy, windows and blackouts a quote reads, with the BRD defaults where none are stored. */
  private async loadTerms(tx: BookingsTx, amenity: Amenity) {
    return {
      windows: await tx.schedules.list(amenity.id),
      blackouts: await tx.blackouts.list(amenity.id),
      prices: (await tx.prices.get(amenity.id)) ?? defaultPriceTable(),
      policy: (await tx.policies.get(amenity.id)) ?? [...DEFAULT_CANCELLATION_TIERS],
    };
  }

  private async readOne(
    actor: Actor,
    propertyId: string,
    bookingId: string,
    meta: RequestMeta,
    mineOnly: boolean,
  ): R<BookingDto> {
    const e = await enterBooking(this.d, actor, propertyId, 'booking:read', meta, { type: 'booking', id: bookingId });
    if (!e.ok) return e;
    const own = e.value.own || mineOnly;
    const memberId = own
      ? await this.d.members.memberIdForUser({ tenantId: e.value.tenantId, propertyId, userId: actor.userId })
      : null;
    const scope = { ...e.value, own };
    const read = await this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const b = await tx.bookings.get(bookingId);
      if (!b || (own && (memberId === null || b.memberId !== memberId))) return null;
      // I6 slice 8 (BKG-12): its deposit decision, in the same read.
      // I6 slice 10 fix (R37 / OQ-308): a paid booking's own saga rows (bookings schema only), for its payment decision.
      return {
        b,
        deposit: (await depositsOf(tx.deposits, [b])).get(b.id) ?? null,
        payments: b.paymentOption != null ? await tx.payments.ofBooking(b.id) : [],
      };
    });
    const found = read?.b ?? null;
    if (!found)
      return notFoundAudited(
        this.d,
        actor,
        'booking:read',
        scope,
        propertyId,
        { type: 'booking', id: bookingId },
        meta,
      );
    // OQ-219: the override reason is shown to staff only, never on a consumer's read or on `/me`.
    // BKG-12: the deposit reason likewise (staff only).
    const read1 = withPaymentDecision(
      withDeposit(toBookingDto(found, { staff: !own }), found, read?.deposit ?? null, !own),
      read?.payments ?? [],
    );
    // R38 / OQ-309: the staff read of a booking with a deposit says who decides it (bkg.deposit_release; never on /me).
    const dto =
      !own && read1.deposit
        ? withDepositMode(read1, await this.d.flags.isEnabled(e.value.tenantId, 'bkg.deposit_release'))
        : read1;
    return ok((await this.withRefs(e.value.tenantId, propertyId, [dto]))[0]!);
  }

  private async readPage(
    e: BookingEntered,
    propertyId: string,
    actor: Actor,
    filter: BookingListFilter,
    limit: number,
    cursor: string | undefined,
    staffView: boolean,
  ): R<Page<BookingDto>> {
    const { page, deposits } = await this.d.uow.run(
      { tenantId: e.tenantId, propertyId, userId: actor.userId },
      async (tx) => {
        const page = await tx.bookings.list(filter, { limit, ...(cursor ? { cursor } : {}) });
        // I6 slice 8 (BKG-12): the deposit decisions of the page, one batched read (API-08).
        return { page, deposits: await depositsOf(tx.deposits, page.items) };
      },
    );
    return ok({
      items: await this.withRefs(
        e.tenantId,
        propertyId,
        page.items.map((b) =>
          withDeposit(toBookingDto(b, { staff: staffView }), b, deposits.get(b.id) ?? null, staffView),
        ),
      ),
      nextCursor: page.nextCursor,
    });
  }
}

/** OQ-219: the defaulter override is a staff `booking:create` with a reason, never a consumer's (403, no denial row). */
const overrideForbidden = (): DomainError =>
  domainError(AppErrorCodes.FORBIDDEN, 'Only staff may override the defaulter block', [
    { field: 'defaulterOverrideReason', message: 'staff only' },
  ]);

const termsChanged = (): DomainError =>
  domainError(BookingErrorCodes.TERMS_CHANGED, 'The booking terms changed since the quote; review them again');

export const validation = (field: string, message: string): DomainError =>
  domainError(BookingErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);

// The audit shape of a booking lives in its own module (payment-saga reads it too, without a cycle through this file).
export { bookingAudit };

/** Event payload: identifiers and facts only; no names, contacts or free text (CLAUDE.md section 10). */
