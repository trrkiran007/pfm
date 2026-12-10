import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  BookingListQuery,
  BookingParams,
  BookingReadQuery,
  BookingSettingsBody,
  BookingSettingsParams,
  CancelBody,
  CancellationPreviewQuery,
  ClosureBody,
  CreateBookingBody,
  DepositReleaseBody,
  OpenBookingPaymentOrderBody,
  PayBookingFromCreditBody,
  SwitchBookingPaymentOptionBody,
  QuoteBody,
  QuoteQuery,
  RejectBody,
  VersionBody,
} from '@propsquare/contracts';
import { parseLocalDate, type Actor, type LocalDate } from '@propsquare/shared-kernel';
import { ApiError } from '../http/api-error';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { parseList, shape } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { SERVICES, type AppServices } from '../composition/tokens';
import {
  bookingPageOut,
  bookingPaymentOrderView,
  bookingView,
  cancellationPreviewView,
  quoteView,
} from './bookings-views';

/** A property-local calendar date from the query, or a 400 naming the field (API-08). */
const localDate = (value: string | undefined, field: string): LocalDate | undefined => {
  if (value === undefined) return undefined;
  try {
    return parseLocalDate(value);
  } catch {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Validation failed', [
      { field, message: 'must be a real calendar date' },
    ]);
  }
};

/** BKG-02 quotes, BKG-03/06 creation, BKG-09 reads and BKG-10/11 booking settings. Module `booking` (ORG-04), checked in the use case. */
@Controller({ path: 'properties', version: '1' })
export class BookingsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Post(':propertyId/bookings/quote')
  @HttpCode(200)
  async quote(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(QuoteBody, body);
    // API-08 (I6 slice 2): `fields` trims the top-level fields; `include` names nothing yet (unknown names are ignored).
    const q = parse(QuoteQuery, query);
    const view = unwrap(
      await this.s.slots.quote(
        actor,
        id,
        {
          amenityId: b.amenityId,
          startsAt: b.startsAt.map((s) => new Date(s)),
          headCount: b.headCount,
          unitId: b.unitId ?? null,
          // I6 slice 7 (BR-BKG-06, OQ-20): staff only, the member whose account the defaulter status is read for.
          memberId: b.memberId ?? null,
        },
        meta,
      ),
    );
    return shape(quoteView(view), parseList(q.fields));
  }

  /** BKG-03 / BKG-06: book. Idempotency-Key required (ADR-0007); a repeat with the same key returns the first booking. */
  @Post(':propertyId/bookings')
  @Idempotent()
  async create(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
  ) {
    const b = parse(CreateBookingBody, body);
    const r = unwrap(
      await this.s.bookings.create(
        actor,
        id,
        {
          amenityId: b.amenityId,
          startsAt: b.startsAt.map((s) => new Date(s)),
          headCount: b.headCount,
          unitId: b.unitId ?? null,
          memberId: b.memberId ?? null,
          acceptedTermsHash: b.acceptedTermsHash ?? null,
          // I6 slice 3 (BKG-04): a consumer's online paid selection is held; absent keeps the interim refusal (OQ-40).
          paymentOption: b.paymentOption ?? null,
          // I6 slice 6 (BKG-06, OQ-214): the money staff took offline (the amount in paise as a decimal string).
          offline: b.offline
            ? {
                mode: b.offline.mode,
                amountMinor: BigInt(b.offline.amount),
                receivedOn: b.offline.receivedOn,
                reference: b.offline.reference ?? null,
                bankName: b.offline.bankName ?? null,
              }
            : null,
          // I6 slice 7 (BR-BKG-06, OQ-219): staff only, the reason to book over the defaulter block.
          defaulterOverrideReason: b.defaulterOverrideReason ?? null,
          idempotency: { key: idem.key, requestHash: idem.requestHash },
        },
        meta,
      ),
    );
    return bookingView(r.body);
  }

  /**
   * BKG-04 / PAY-01 (I6 slice 3, ADR-0006 step 2): the consumer opens the online payment order of their held paid booking.
   * Idempotency-Key required (ADR-0007); the answer is the hosted checkout data and the remaining hold (OQ-218).
   */
  @Post(':propertyId/bookings/:bookingId/payment-order')
  @Idempotent()
  async openPaymentOrder(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
  ) {
    const p = parse(BookingParams, { propertyId: id, bookingId });
    // PAY-09 / R17 (I6 slice 3 fix): the online method and the convenience fee the quote showed; both optional.
    const b = parse(OpenBookingPaymentOrderBody, body ?? {});
    const r = unwrap(
      await this.s.bookingPayments.openOrder(
        actor,
        p.propertyId,
        p.bookingId,
        {
          method: b.method ?? null,
          convenienceFeeMinor: b.convenienceFee === undefined ? null : BigInt(b.convenienceFee),
        },
        { key: idem.key, requestHash: idem.requestHash },
        meta,
      ),
    );
    return bookingPaymentOrderView(r.body);
  }

  /**
   * OQ-213 / OQ-236 (I6 slice 4): the consumer pays their held account-credit booking from the account's usable credit.
   * Idempotency-Key required (ADR-0007); the answer is the booking (confirmed, or pending approval).
   */
  @Post(':propertyId/bookings/:bookingId/pay-from-credit')
  @HttpCode(200)
  @Idempotent()
  async payFromCredit(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
  ) {
    const p = parse(BookingParams, { propertyId: id, bookingId });
    parse(PayBookingFromCreditBody, body ?? {});
    const r = unwrap(
      await this.s.bookingPayments.payFromCredit(
        actor,
        p.propertyId,
        p.bookingId,
        { key: idem.key, requestHash: idem.requestHash },
        meta,
      ),
    );
    return bookingView(r.body);
  }

  /**
   * Fix F13 (owner ruling R14, OQ-253): the booker switches a held booking between online and account credit while the hold is
   * live and no payment started. Idempotency-Key required (ADR-0007); the answer is the booking.
   */
  @Post(':propertyId/bookings/:bookingId/payment-option')
  @HttpCode(200)
  @Idempotent()
  async switchPaymentOption(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
  ) {
    const p = parse(BookingParams, { propertyId: id, bookingId });
    const b = parse(SwitchBookingPaymentOptionBody, body);
    const r = unwrap(
      await this.s.bookingPayments.switchPaymentOption(
        actor,
        p.propertyId,
        p.bookingId,
        { paymentOption: b.paymentOption, version: b.version },
        { key: idem.key, requestHash: idem.requestHash },
        meta,
      ),
    );
    return bookingView(r.body);
  }

  /** BKG-09: staff calendar and daily list (filters: amenity, member, status, date range); consumers see their own. */
  @Get(':propertyId/bookings')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const query = parse(BookingListQuery, q);
    const page = unwrap(
      await this.s.bookings.list(
        actor,
        id,
        {
          limit: query.limit,
          cursor: query.cursor,
          amenityId: query.amenityId,
          memberId: query.memberId,
          statuses: query.status ? [query.status] : undefined,
          from: localDate(query.from, 'from'),
          to: localDate(query.to, 'to'),
        },
        meta,
      ),
    );
    // API-08 (I6 slice 3): `fields` trims each booking; `include` names nothing yet.
    return bookingPageOut(page, parseList(query.fields));
  }

  @Get(':propertyId/bookings/:bookingId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(BookingParams, { propertyId: id, bookingId });
    // API-08 (I6 slice 3): `fields` trims the top-level fields; `include` names nothing yet.
    const q = parse(BookingReadQuery, query);
    return shape(
      bookingView(unwrap(await this.s.bookings.get(actor, p.propertyId, p.bookingId, meta))),
      parseList(q.fields),
    );
  }

  /** BKG-07: approve a pending booking (booking:update, OQ-38). */
  @Post(':propertyId/bookings/:bookingId/approve')
  @HttpCode(200)
  async approve(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(VersionBody, body);
    return bookingView(unwrap(await this.s.lifecycle.approve(actor, id, bookingId, b.version, meta)));
  }

  /** BKG-07: reject a pending booking with a reason (booking:update, OQ-38). */
  @Post(':propertyId/bookings/:bookingId/reject')
  @HttpCode(200)
  async reject(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(RejectBody, body);
    return bookingView(
      unwrap(await this.s.lifecycle.reject(actor, id, bookingId, { version: b.version, reason: b.reason }, meta)),
    );
  }

  /** BKG-08 / BR-BKG-05: cancel (consumer own, or staff). Idempotent (ADR-0007); records the refund. */
  @Post(':propertyId/bookings/:bookingId/cancel')
  @HttpCode(200)
  @Idempotent()
  async cancel(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
  ) {
    const b = parse(CancelBody, body);
    const r = unwrap(
      await this.s.lifecycle.cancel(
        actor,
        id,
        bookingId,
        {
          version: b.version,
          reason: b.reason ?? null,
          // OQ-54 (I6 slice 5): staff only; the use case refuses a consumer.
          propertyInitiated: b.propertyInitiated ?? false,
          idempotency: { key: idem.key, requestHash: idem.requestHash },
        },
        meta,
      ),
    );
    return bookingView(r.body);
  }

  /**
   * OQ-56 / BR-BKG-05 (I6 slice 5): what cancelling the booking now would refund (read-only; the booker or staff who may cancel).
   * API-08: `fields` trims the top-level fields; `include` names nothing.
   */
  @Get(':propertyId/bookings/:bookingId/cancellation-preview')
  async cancellationPreview(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(BookingParams, { propertyId: id, bookingId });
    const q = parse(CancellationPreviewQuery, query);
    return shape(
      cancellationPreviewView(
        unwrap(
          await this.s.lifecycle.cancellationPreview(
            actor,
            p.propertyId,
            p.bookingId,
            { propertyInitiated: q.propertyInitiated },
            meta,
          ),
        ),
      ),
      parseList(q.fields),
    );
  }

  /** BKG-11: check-in (booking:update; flag bkg.attendance). */
  @Post(':propertyId/bookings/:bookingId/check-in')
  @HttpCode(200)
  async checkIn(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(VersionBody, body);
    return bookingView(unwrap(await this.s.lifecycle.checkIn(actor, id, bookingId, b.version, meta)));
  }

  /** BKG-11: complete a checked-in booking (booking:update; flag bkg.attendance). */
  @Post(':propertyId/bookings/:bookingId/complete')
  @HttpCode(200)
  async complete(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(VersionBody, body);
    return bookingView(unwrap(await this.s.lifecycle.complete(actor, id, bookingId, b.version, meta)));
  }

  /** BKG-11: mark a no-show after the grace period (booking:update; flag bkg.attendance). */
  @Post(':propertyId/bookings/:bookingId/no-show')
  @HttpCode(200)
  async noShow(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(VersionBody, body);
    return bookingView(unwrap(await this.s.lifecycle.noShow(actor, id, bookingId, b.version, meta)));
  }

  /**
   * BKG-12 / OQ-220 / OQ-225 (I6 slice 8): staff decide an ended booking's deposit once (booking:update; flag
   * bkg.deposit_release). Idempotent (ADR-0007); the released part is credited by Receivables from the outbox event.
   */
  @Post(':propertyId/bookings/:bookingId/deposit-release')
  @HttpCode(200)
  @Idempotent()
  async releaseDeposit(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
  ) {
    const b = parse(DepositReleaseBody, body);
    const r = unwrap(
      await this.s.deposits.release(
        actor,
        id,
        bookingId,
        {
          version: b.version,
          releasedMinor: BigInt(b.released),
          reason: b.reason ?? null,
          idempotency: { key: idem.key, requestHash: idem.requestHash },
        },
        meta,
      ),
    );
    return bookingView(r.body);
  }

  /** AMN-09: close an amenity for a period (amenity:update). Idempotent (ADR-0007). */
  @Post(':propertyId/amenities/:amenityId/closures')
  @Idempotent()
  async close(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
  ) {
    const b = parse(ClosureBody, body);
    const r = unwrap(
      await this.s.lifecycle.close(
        actor,
        id,
        amenityId,
        {
          startsAt: new Date(b.startsAt),
          endsAt: new Date(b.endsAt),
          reason: b.reason,
          idempotency: { key: idem.key, requestHash: idem.requestHash },
        },
        meta,
      ),
    );
    return r.body;
  }

  @Get(':propertyId/booking-settings')
  async settings(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(BookingSettingsParams, { propertyId: id });
    return unwrap(await this.s.catalogue.getBookingSettings(actor, id, meta));
  }

  @Patch(':propertyId/booking-settings')
  async updateSettings(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const { version, ...patch } = parse(BookingSettingsBody, body);
    return unwrap(await this.s.catalogue.updateBookingSettings(actor, id, patch, version, meta));
  }
}
