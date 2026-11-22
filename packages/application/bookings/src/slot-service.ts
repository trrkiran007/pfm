import { AppErrorCodes, type RequestMeta } from '@propsquare/application-kernel';
import {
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
  type PriceTable,
  type Quote,
  type Slot,
  type SlotView,
  type WeeklyWindow,
} from '@propsquare/domain-bookings';
import {
  domainError,
  err,
  localDateInZone,
  ok,
  type Actor,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { enter, notFoundAudited, type Entered } from './access';
import type { BookingsDeps, BookingsTx, R } from './ports';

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
}

export interface QuoteView {
  readonly quote: Quote;
  /** BKG-02: SHA-256 of the canonical terms. Creation must echo it back (TERMS_CHANGED on mismatch). */
  readonly termsHash: string;
  readonly slots: readonly Slot[];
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
   * BKG-02 quote. The selection must be consecutive grid starts and every slot must be free now. The price
   * breakdown is the domain quote; its termsHash is the SHA-256 of its canonical terms.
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
    const days = [...new Set(req.startsAt.map((s) => localDateInZone(s, e.value.timezone)))];
    return this.snapshot(e.value, propertyId, actor, req.amenityId, meta, async (tx, ctx) => {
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
        termsHash: this.d.digest.sha256Hex(quoted.value.canonicalTerms),
        slots: picked.value,
      });
    });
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

const unavailable = (reason: string, startsAt?: Date): DomainError =>
  domainError('SLOT_UNAVAILABLE', 'The selected slot is not available', [
    { reason, ...(startsAt ? { startsAt: startsAt.toISOString() } : {}) },
  ]);
