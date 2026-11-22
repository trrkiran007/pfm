import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  BookingListQuery,
  BookingParams,
  BookingSettingsBody,
  BookingSettingsParams,
  CreateBookingBody,
  QuoteBody,
} from '@propsquare/contracts';
import { parseLocalDate, type Actor, type LocalDate } from '@propsquare/shared-kernel';
import { ApiError } from '../http/api-error';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { SERVICES, type AppServices } from '../composition/tokens';
import { bookingPageOut, bookingView, quoteView } from './bookings-views';

/** A property-local calendar date from the query, or a 400 naming the field (API-08). */
const localDate = (value: string | undefined, field: string): LocalDate | undefined => {
  if (value === undefined) return undefined;
  try {
    return parseLocalDate(value);
  } catch {
    throw new ApiError(400, 'VALIDATION_FAILED', 'Validation failed', [{ field, message: 'must be a real calendar date' }]);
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
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(QuoteBody, body);
    const view = unwrap(
      await this.s.slots.quote(
        actor,
        id,
        { amenityId: b.amenityId, startsAt: b.startsAt.map((s) => new Date(s)), headCount: b.headCount },
        meta,
      ),
    );
    return quoteView(view);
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
          idempotency: { key: idem.key, requestHash: idem.requestHash },
        },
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
    return bookingPageOut(page);
  }

  @Get(':propertyId/bookings/:bookingId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(BookingParams, { propertyId: id, bookingId });
    return bookingView(unwrap(await this.s.bookings.get(actor, p.propertyId, p.bookingId, meta)));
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
