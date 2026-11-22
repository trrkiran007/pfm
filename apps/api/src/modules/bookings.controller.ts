import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import { BookingSettingsBody, BookingSettingsParams, QuoteBody } from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { SERVICES, type AppServices } from '../composition/tokens';
import { quoteView } from './bookings-views';

/** BKG-02 quotes (read-only) and BKG-10/11 booking settings. Module `booking` (ORG-04), checked in the use case. */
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
