import { AppErrorCodes, type RequestMeta } from '@propsquare/application-kernel';
import {
  defaulterBlockApplies,
  computeAvailability,
  DEFAULT_CANCELLATION_TIERS,
  defaultPriceTable,
  listDays,
  quoteBooking,
  selectSlots,
  slotGrid,
  type Amenity,
  type Blackout,
  type CancellationTier,
  type ChargedQuote,
  type PriceTable,
  type Quote,
  type Slot,
  type SlotView,
  type WeeklyWindow,
} from '@propsquare/domain-bookings';
import {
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
import { enter, notFoundAudited, type Entered } from './access';
import type { BookingCreditParty, BookingFeeQuote, BookingsDeps, BookingsTx, R } from './ports';
import { billingDisabled, billingEnabled, priceQuote } from './quote-charge';
import { quoteDefaulter, readStanding, type QuoteDefaulter } from './defaulter-check';

/** The most days one availability request may span (a week view is the common case). */
export const MAX_AVAILABILITY_DAYS = 31;

export interface AvailabilityView {
  readonly timezone: string;
  readonly slotMinutes: number;
  readonly bufferMinutes: number;
  readonly mode: Amenity['mode'];
  readonly capacity: number;
  readonly slots: readonly SlotView[];
}

export interface QuoteRequest {
  readonly amenityId: string;
  readonly startsAt: readonly Date[];
  readonly headCount: number;
  /**
   * I6 slice 2 (OQ-20, OQ-213): the unit the consumer would book for, naming the account whose usable credit the quote
   * shows. Optional; staff quotes show no credit. I6 slice 7 (BR-BKG-06): staff name it to see the unit account's defaulter status.
   */
  readonly unitId?: string | null | undefined;
  /**
   * I6 slice 7 (BR-BKG-06, OQ-20): staff only, in a property without units: the member whose account's defaulter status the quote
   * shows. Consumers' quotes ignore it (their own member is used).
   */
  readonly memberId?: string | null | undefined;
}

/** OQ-213: the usable advance credit of the account a consumer's booking would be made against. */
export interface QuoteCredit {
  /** The account; null while the party has none (no posting yet). */
  readonly accountId: string | null;
  readonly usableMinor: bigint;
  /** OQ-213: true when the usable credit covers the whole total (pay from credit is offered from slice 4). */
  readonly coversTotal: boolean;
}

export interface QuoteView {
  /** BKG-02 (I6 slice 2): tax, round-off and total priced by Receivables; terms v2 when paid, the I3 terms v1 when free. */
  readonly quote: ChargedQuote;
  /** BKG-02: SHA-256 of the canonical terms. Creation must echo it back (TERMS_CHANGED on mismatch). */
  readonly termsHash: string;
  readonly slots: readonly Slot[];
  /**
   * OQ-213: consumers only (absent from staff quotes). Null for a free quote, a consumer without a member in the property,
   * or a quote that names no unit in a property with units.
   */
  readonly credit?: QuoteCredit | null;
  /**
   * Fix F6 (PAY-09, OQ-246, R17): consumers only, present only while a convenience fee applies: per online method the fee and
   * the amount payable (the booking total plus the fee), and whether the order must name its method. Never part of the
   * booking charge, the snapshot or the terms.
   */
  readonly convenienceFees?: BookingFeeQuote;
  /**
   * I6 slice 7 (BR-BKG-06, OQ-219): present only while the amenity's defaulter block is on: whether creation would be refused for
   * the account the booking would be made against and its days overdue (null days when the standing could not be read: blocked,
   * fail closed). Null when the quote names no account (a consumer's quote without a unit in a property with units; a staff quote
   * naming neither unit nor member). Never an amount or an invoice number (ADR-0008).
   */
  readonly defaulter?: QuoteDefaulter | null;
}

/** What the read transaction of a quote answers: the domain quote and the rule's charge head (I6 slice 2). */
interface ReadQuote {
  readonly quote: Quote;
  readonly slots: readonly Slot[];
  readonly chargeHeadId: string | null;
  /** I6 slice 7 (BR-BKG-06): the amenity as read (its defaulter block and N days). */
  readonly amenity: Amenity;
}

/** BKG-01 availability and BKG-02 quotes. Read-only: nothing is held or written (holds arrive with I6). */
export class SlotService {
  constructor(private readonly d: BookingsDeps) {}

  /** Availability per slot for an inclusive date range in the property timezone (BKG-01, BKG-05). */
  async availability(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    range: { readonly from: LocalDate; readonly to: LocalDate },
    meta: RequestMeta,
  ): R<AvailabilityView> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:read',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    if (range.to < range.from) return err(rangeError('to must not be before from'));
    const days = listDays(range.from, range.to);
    if (days.length > MAX_AVAILABILITY_DAYS)
      return err(rangeError(`at most ${MAX_AVAILABILITY_DAYS} days per request`));
    return this.snapshot(e.value, propertyId, actor, amenityId, meta, async (tx, ctx) => {
      const grid = slotGrid(days, ctx.windows, ctx.amenity.slotMinutes, ctx.amenity.bufferMinutes, e.value.timezone);
      const bookings = await bookingsAcross(tx, amenityId, grid);
      return ok({
        timezone: e.value.timezone,
        slotMinutes: ctx.amenity.slotMinutes,
        bufferMinutes: ctx.amenity.bufferMinutes,
        mode: ctx.amenity.mode,
        capacity: ctx.amenity.capacity,
        slots: computeAvailability({
          slots: grid,
          now: this.d.clock.now(),
          zone: e.value.timezone,
          mode: ctx.amenity.mode,
          capacity: ctx.amenity.capacity,
          status: ctx.amenity.status,
          limits: ctx.amenity.limits,
          blackouts: ctx.blackouts,
          bookings,
        }),
      });
    });
  }

  /**
   * BKG-02 quote. The selection must be consecutive grid starts and every slot must be free now. The price breakdown is
   * the domain quote, read in one bookings transaction; a paid selection is then priced by Receivables' published
   * BookingChargeQuery outside it (I6 slice 2, OQ-208, OQ-230): tax per line, round-off and total, or 422
   * BOOKING_CHARGE_NOT_POSTABLE with its stable reason (OQ-232, OQ-228). Its termsHash is the SHA-256 of terms v2 (v1 when
   * free). A consumer's quote shows the usable credit of the account the booking would be made against (OQ-213).
   */
  async quote(actor: Actor, propertyId: string, req: QuoteRequest, meta: RequestMeta): R<QuoteView> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:read',
      meta,
      { type: 'amenity', id: req.amenityId },
      'booking',
    );
    if (!e.ok) return e;
    if (req.startsAt.length === 0) return err(rangeError('select at least one slot'));
    const unitId = req.unitId ?? null;
    if (unitId !== null && !isUuid(unitId)) return err(unitError('must be a UUID or null'));
    const staffMemberId = e.value.staff ? (req.memberId ?? null) : null;
    if (staffMemberId !== null && !isUuid(staffMemberId))
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'memberId', message: 'must be a UUID or null' },
        ]),
      );
    const days = [...new Set(req.startsAt.map((s) => localDateInZone(s, e.value.timezone)))];
    const read = await this.snapshot<ReadQuote>(e.value, propertyId, actor, req.amenityId, meta, async (tx, ctx) => {
      if (ctx.amenity.status !== 'active')
        return err(unavailable(ctx.amenity.status === 'hidden' ? 'not_bookable' : 'maintenance'));
      const grid = slotGrid(days, ctx.windows, ctx.amenity.slotMinutes, ctx.amenity.bufferMinutes, e.value.timezone);
      const picked = selectSlots(grid, req.startsAt);
      if (!picked.ok) return picked;
      const bookings = await bookingsAcross(tx, req.amenityId, picked.value);
      const views = computeAvailability({
        slots: picked.value,
        now: this.d.clock.now(),
        zone: e.value.timezone,
        mode: ctx.amenity.mode,
        capacity: ctx.amenity.capacity,
        status: ctx.amenity.status,
        limits: ctx.amenity.limits,
        blackouts: ctx.blackouts,
        bookings,
      });
      const blocked = views.find((v) => v.state !== 'free');
      if (blocked) return err(unavailable(blocked.reason ?? 'taken', blocked.startsAt));
      const quoted = quoteBooking({
        amenity: {
          id: ctx.amenity.id,
          mode: ctx.amenity.mode,
          capacity: ctx.amenity.capacity,
          slotMinutes: ctx.amenity.slotMinutes,
          rulesText: ctx.amenity.rulesText,
        },
        prices: ctx.prices,
        policy: ctx.policy,
        slots: picked.value,
        headCount: req.headCount,
        zone: e.value.timezone,
      });
      if (!quoted.ok) return quoted;
      return ok({
        quote: quoted.value,
        slots: picked.value,
        chargeHeadId: ctx.prices.chargeHeadId ?? null,
        amenity: ctx.amenity,
      });
    });
    if (!read.ok) return read;

    // ADR-0012 addendum B: the unit the body names is checked after the path checks; residency answers in its own
    // transaction, after the bookings read closed. F5: on the first slot's day, as creation checks it.
    // Fix F5 (BR-BKG-06): staff name the member, whom residency checks the same way (with the unit, if named).
    const party = e.value.staff
      ? await this.staffParty(e.value, propertyId, unitId, staffMemberId, days[0]!)
      : await this.consumerParty(e.value, propertyId, actor, unitId, days[0]!);
    if (!party.ok) return party;
    // F2 (owner R12): a paid amenity of a property with billing disabled is 403 MODULE_DISABLED, before any pricing.
    if (read.value.quote.requiresPayment && !(await billingEnabled(this.d, e.value.tenantId, propertyId)))
      return err(billingDisabled());

    const scope = { tenantId: e.value.tenantId, propertyId, timezone: e.value.timezone };
    const charged = await priceQuote(this.d, scope, read.value.quote, read.value.chargeHeadId);
    if (!charged.ok) return charged;
    const view: QuoteView = {
      quote: charged.value,
      termsHash: this.d.digest.sha256Hex(charged.value.canonicalTerms),
      slots: read.value.slots,
    };
    // I6 slice 7 (BR-BKG-06, OQ-20): while the block is on, the defaulter status of the account the booking would be made against:
    // the consumer's (as for credit), or for staff the unit or member they name as residency checked it (fix F5).
    const account = party.value;
    // Fix F12 (OQ-289, R31): while billing is off for the property the block does not apply and the quote omits `defaulter`.
    const blockApplies =
      read.value.amenity.eligibility.blockDefaulters &&
      defaulterBlockApplies(true, await billingEnabled(this.d, e.value.tenantId, propertyId));
    const defaulter = blockApplies
      ? {
          defaulter:
            account === null
              ? null
              : quoteDefaulter(
                  read.value.amenity,
                  await readStanding(this.d, scope, account, localDateInZone(this.d.clock.now(), e.value.timezone), {
                    amenityId: req.amenityId,
                    operation: 'quote',
                  }),
                ),
        }
      : {};
    if (e.value.staff) return ok({ ...view, ...defaulter });
    const credit = await this.creditOf(scope, actor.userId, party.value, charged.value);
    // Fix F6 (PAY-09, OQ-246, owner ruling R17): the I5 convenience fee per online method on the quoted total, as Receivables
    // computes it; shown only when a fee applies (flag on and a property passing a fee to the payer), else nothing changes.
    const fees =
      charged.value.requiresPayment && this.d.checkout
        ? await this.d.checkout.convenienceFees({
            tenantId: scope.tenantId,
            propertyId,
            amountMinor: charged.value.totalMinor,
          })
        : null;
    return ok({ ...view, credit, ...(fees ? { convenienceFees: fees } : {}), ...defaulter });
  }

  /**
   * OQ-20 / OQ-213: the account a consumer's booking would be made against: the unit's when the quote names a unit the
   * consumer's member actively occupies on the first slot's day (F5, the day creation checks), the member's own in a
   * property without units, none otherwise. A unit the consumer does not occupy (another unit, another property's, another
   * tenant's, or no member here) is one uniform 400 on unitId with no denial row (ADR-0012 addendum B). Whether the
   * consumer may see that account's credit now is Receivables' decision (F1).
   */
  private async consumerParty(
    e: Entered,
    propertyId: string,
    actor: Actor,
    unitId: string | null,
    firstDay: LocalDate,
  ): R<BookingCreditParty | null> {
    const memberId = await this.d.members.memberIdForUser({ tenantId: e.tenantId, propertyId, userId: actor.userId });
    if (unitId !== null) {
      const eligibility =
        memberId === null
          ? null
          : await this.d.members.bookingEligibility({
              tenantId: e.tenantId,
              propertyId,
              memberId,
              unitId,
              onDate: firstDay,
            });
      if (!eligibility?.occupancy) return err(unitError('must name a unit you occupy in this property'));
      return ok({ kind: 'unit', id: unitId });
    }
    if (e.hasUnits || memberId === null) return ok(null);
    return ok({ kind: 'member', id: memberId });
  }

  /**
   * Fix F5 (BR-BKG-06, OQ-20, ADR-0005): the account a staff booking would be made against, checked through residency's published
   * query as creation checks it: the member staff name must be a member of this property (else 400 on memberId) and, when they
   * name a unit, occupy it on the first slot's day (else 400 on unitId); then the unit's account, or the member's in a property
   * without units. A unit named without its member cannot be checked there, so the quote names no account (defaulter null).
   */
  private async staffParty(
    e: Entered,
    propertyId: string,
    unitId: string | null,
    memberId: string | null,
    firstDay: LocalDate,
  ): R<BookingCreditParty | null> {
    if (memberId === null) return ok(null);
    const eligibility = await this.d.members.bookingEligibility({
      tenantId: e.tenantId,
      propertyId,
      memberId,
      unitId,
      onDate: firstDay,
    });
    if (!eligibility)
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'memberId', message: 'must name a member of this property' },
        ]),
      );
    if (unitId !== null) {
      if (!eligibility.occupancy) return err(unitError('must name a unit the member occupies in this property'));
      return ok({ kind: 'unit', id: unitId });
    }
    return ok(e.hasUnits ? null : { kind: 'member', id: memberId });
  }

  /**
   * OQ-213: the usable credit of the party's account (read outside every bookings transaction); null for a free quote.
   * F1 (R11, R12, OQ-94): Receivables decides whether this user may see the account now; null when it answers no.
   */
  private async creditOf(
    scope: { readonly tenantId: string; readonly propertyId: string },
    userId: string,
    party: BookingCreditParty | null,
    quote: ChargedQuote,
  ): Promise<QuoteCredit | null> {
    if (party === null || !quote.requiresPayment) return null;
    const [found] = await this.d.credit.usable({
      tenantId: scope.tenantId,
      propertyId: scope.propertyId,
      userId,
      parties: [party],
    });
    if (!found) return null;
    return {
      accountId: found.accountId,
      usableMinor: found.usableMinor,
      coversTotal: found.usableMinor >= quote.totalMinor,
    };
  }

  /**
   * One read transaction per request: the amenity with its windows, blackouts, prices and policy, then the
   * computation. Missing amenities are audited NOT_FOUND; hidden amenities are NOT_FOUND for consumers.
   */
  private async snapshot<T>(
    e: Entered,
    propertyId: string,
    actor: Actor,
    amenityId: string,
    meta: RequestMeta,
    build: (tx: BookingsTx, ctx: LoadedAmenity) => Promise<Result<T, DomainError>>,
  ): R<T> {
    const outcome = await this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const ctx = await loadAmenity(tx, amenityId);
      if (!ctx) return { kind: 'missing' as const };
      if (!e.staff && ctx.amenity.status === 'hidden') return { kind: 'hidden' as const };
      return { kind: 'found' as const, result: await build(tx, ctx) };
    });
    if (outcome.kind === 'missing') {
      return notFoundAudited(this.d, actor, 'amenity:read', e, propertyId, { type: 'amenity', id: amenityId }, meta);
    }
    if (outcome.kind === 'hidden') return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    return outcome.result;
  }
}

/** What a slot computation reads about one amenity. */
export interface LoadedAmenity {
  readonly amenity: Amenity;
  readonly windows: readonly WeeklyWindow[];
  readonly blackouts: readonly Blackout[];
  readonly prices: PriceTable;
  readonly policy: readonly CancellationTier[];
}

async function loadAmenity(tx: BookingsTx, amenityId: string): Promise<LoadedAmenity | null> {
  const amenity = await tx.amenities.get(amenityId);
  if (!amenity) return null;
  return {
    amenity,
    windows: await tx.schedules.list(amenityId),
    blackouts: await tx.blackouts.list(amenityId),
    prices: (await tx.prices.get(amenityId)) ?? defaultPriceTable(),
    policy: (await tx.policies.get(amenityId)) ?? [...DEFAULT_CANCELLATION_TIERS],
  };
}

/** Bookings that could block any of the slots: one overlap query over the whole span of the grid. */
async function bookingsAcross(tx: BookingsTx, amenityId: string, slots: readonly Slot[]) {
  if (slots.length === 0) return [];
  const from = slots[0]!.startsAt;
  const to = slots[slots.length - 1]!.blockedUntil;
  return tx.bookings.overlapping(amenityId, from, to);
}

const rangeError = (message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field: 'range', message }]);

const unitError = (message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field: 'unitId', message }]);

const unavailable = (reason: string, startsAt?: Date): DomainError =>
  domainError('SLOT_UNAVAILABLE', 'The selected slot is not available', [
    { reason, ...(startsAt ? { startsAt: startsAt.toISOString() } : {}) },
  ]);
