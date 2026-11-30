import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  AffectedBookingsQuery,
  AmenityItemParams,
  AmenityListQuery,
  AvailabilityQuery,
  BlackoutBody,
  BlackoutItemParams,
  CancellationPolicyBody,
  CreateAmenityBody,
  PatchAmenityBody,
  PhotoConfirmBody,
  PhotoItemParams,
  PhotoOrderBody,
  PhotoUploadBody,
  PriceRulesBody,
  ScheduleBody,
} from '@propsquare/contracts';
import { parseHhmm, type WeeklyWindow, type Weekday } from '@propsquare/application-bookings';
import { parseLocalDate, type Actor } from '@propsquare/shared-kernel';
import { ApiError } from '../http/api-error';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { SERVICES, type AppServices } from '../composition/tokens';
import {
  amenityDetailView,
  amenityPageView,
  amenityView,
  availabilityView,
  blackoutView,
  bookingPageOut,
  priceView,
  tiersView,
  windowView,
} from './bookings-views';

const badField = (field: string, message: string) =>
  new ApiError(400, 'VALIDATION_FAILED', 'Validation failed', [{ field, message }]);

const minutes = (value: string, field: string): number => {
  const m = parseHhmm(value);
  if (m === null) throw badField(field, 'use HH:MM (24:00 is the end of the day)');
  return m;
};

const localDate = (value: string, field: string) => {
  try {
    return parseLocalDate(value);
  } catch {
    throw badField(field, 'must be a real calendar date');
  }
};

/** AMN-01..09 catalogue (weekly hours, blackouts, prices, cancellation) and BKG-01 availability. Module `amenities`. */
@Controller({ path: 'properties', version: '1' })
export class AmenitiesController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get(':propertyId/amenities')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(AmenityListQuery, q);
    const page = unwrap(
      await this.s.catalogue.listAmenities(
        actor,
        id,
        {
          limit: p.limit,
          ...(p.cursor ? { cursor: p.cursor } : {}),
          ...(p.status ? { status: p.status } : {}),
          ...(p.structureNodeId ? { structureNodeId: p.structureNodeId } : {}),
        },
        meta,
      ),
    );
    return amenityPageView(page);
  }

  @Post(':propertyId/amenities')
  async create(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(CreateAmenityBody, body);
    const amenity = unwrap(
      await this.s.catalogue.createAmenity(
        actor,
        id,
        {
          name: b.name,
          category: b.category,
          mode: b.mode,
          ...(b.description !== undefined ? { description: b.description } : {}),
          ...(b.locationText !== undefined ? { locationText: b.locationText } : {}),
          ...(b.capacity !== undefined ? { capacity: b.capacity } : {}),
          ...(b.rulesText !== undefined ? { rulesText: b.rulesText } : {}),
          ...(b.status ? { status: b.status } : {}),
          ...(b.approvalMode ? { approvalMode: b.approvalMode } : {}),
          ...(b.slotMinutes !== undefined ? { slotMinutes: b.slotMinutes } : {}),
          ...(b.bufferMinutes !== undefined ? { bufferMinutes: b.bufferMinutes } : {}),
          ...(b.structureNodeId !== undefined ? { structureNodeId: b.structureNodeId } : {}),
          ...(b.eligibility ? { eligibility: b.eligibility } : {}),
          ...(b.limits ? { limits: b.limits } : {}),
        },
        meta,
      ),
    );
    return amenityView(amenity);
  }

  @Get(':propertyId/amenities/:amenityId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(AmenityItemParams, { propertyId: id, amenityId });
    return amenityDetailView(unwrap(await this.s.catalogue.getAmenity(actor, id, amenityId, meta)));
  }

  @Patch(':propertyId/amenities/:amenityId')
  async update(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const { version, ...b } = parse(PatchAmenityBody, body);
    const amenity = unwrap(
      await this.s.catalogue.updateAmenity(actor, id, amenityId, { ...b, mode: b.mode }, version, meta),
    );
    return amenityView(amenity);
  }

  @Put(':propertyId/amenities/:amenityId/schedule')
  async schedule(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(ScheduleBody, body);
    const windows: WeeklyWindow[] = b.windows.map((w) => ({
      weekday: w.weekday as Weekday,
      openMinute: minutes(w.opens, 'windows.opens'),
      closeMinute: minutes(w.closes, 'windows.closes'),
    }));
    const saved = unwrap(await this.s.catalogue.setSchedule(actor, id, amenityId, windows, b.version, meta));
    return { windows: saved.windows.map(windowView), amenityVersion: saved.amenityVersion };
  }

  @Get(':propertyId/amenities/:amenityId/blackouts')
  async blackouts(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(AmenityItemParams, { propertyId: id, amenityId });
    const items = unwrap(await this.s.catalogue.listBlackouts(actor, id, amenityId, meta));
    return { items: items.map(blackoutView) };
  }

  @Post(':propertyId/amenities/:amenityId/blackouts')
  async addBlackout(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(BlackoutBody, body);
    const created = unwrap(
      await this.s.catalogue.addBlackout(
        actor,
        id,
        amenityId,
        { startsAt: new Date(b.startsAt), endsAt: new Date(b.endsAt), reason: b.reason },
        meta,
      ),
    );
    return blackoutView(created);
  }

  /** OQ-53: the slot-blocking bookings this blackout overlaps, for staff review. Read only; nothing is cancelled. */
  @Get(':propertyId/amenities/:amenityId/blackouts/:blackoutId/affected-bookings')
  async affectedBookings(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Param('blackoutId', ParseUuidV7Pipe) blackoutId: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const params = parse(BlackoutItemParams, { propertyId: id, amenityId, blackoutId });
    const query = parse(AffectedBookingsQuery, q);
    const page = unwrap(
      await this.s.blackoutImpact.list(
        actor,
        params.propertyId,
        params.amenityId,
        params.blackoutId,
        { limit: query.limit, cursor: query.cursor },
        meta,
      ),
    );
    return bookingPageOut(page);
  }

  @Delete(':propertyId/amenities/:amenityId/blackouts/:blackoutId')
  async removeBlackout(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Param('blackoutId', ParseUuidV7Pipe) blackoutId: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(BlackoutItemParams, { propertyId: id, amenityId, blackoutId });
    unwrap(await this.s.catalogue.deleteBlackout(actor, id, amenityId, blackoutId, meta));
    return { ok: true as const };
  }

  @Put(':propertyId/amenities/:amenityId/price-rules')
  async prices(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(PriceRulesBody, body);
    const saved = unwrap(
      await this.s.catalogue.setPriceRules(
        actor,
        id,
        amenityId,
        {
          basis: b.basis,
          standardMinor: BigInt(b.standard),
          depositMinor: BigInt(b.deposit ?? '0'),
          weekendMinor: b.weekend ? BigInt(b.weekend) : null,
          peak: b.peak
            ? {
                weekdays: b.peak.weekdays as Weekday[],
                fromMinute: minutes(b.peak.from, 'peak.from'),
                toMinute: minutes(b.peak.to, 'peak.to'),
                amountMinor: BigInt(b.peak.amount),
              }
            : null,
          // F2 (OQ-208): absent keeps the stored head, null clears it; the use case decides.
          ...(b.chargeHeadId !== undefined ? { chargeHeadId: b.chargeHeadId } : {}),
        },
        b.version,
        meta,
      ),
    );
    return { ...priceView(saved.table), amenityVersion: saved.amenityVersion };
  }

  @Put(':propertyId/amenities/:amenityId/cancellation-policy')
  async policy(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(CancellationPolicyBody, body);
    const saved = unwrap(await this.s.catalogue.setCancellationPolicy(actor, id, amenityId, b.tiers, b.version, meta));
    return { tiers: tiersView(saved.tiers), amenityVersion: saved.amenityVersion };
  }

  @Get(':propertyId/amenities/:amenityId/availability')
  async availability(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(AmenityItemParams, { propertyId: id, amenityId });
    const p = parse(AvailabilityQuery, q);
    const view = unwrap(
      await this.s.slots.availability(
        actor,
        id,
        amenityId,
        { from: localDate(p.from, 'from'), to: localDate(p.to, 'to') },
        meta,
      ),
    );
    return availabilityView(view);
  }

  /** AMN-01 / API-07: signed upload for one photo; the object key is UUID-only. Staff with amenity:update. */
  @Post(':propertyId/amenities/:amenityId/photos/upload-url')
  @HttpCode(200)
  async requestPhotoUpload(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(AmenityItemParams, { propertyId: id, amenityId });
    const b = parse(PhotoUploadBody, body);
    return unwrap(await this.s.catalogue.requestPhotoUpload(actor, id, amenityId, b.contentType, meta));
  }

  /** AMN-01: attaches an uploaded photo after the stored object is checked (type, size). Idempotent per photo. */
  @Post(':propertyId/amenities/:amenityId/photos/:photoId/confirm')
  @HttpCode(200)
  async confirmPhoto(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Param('photoId', ParseUuidV7Pipe) photoId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(PhotoItemParams, { propertyId: id, amenityId, photoId });
    const b = parse(PhotoConfirmBody, body);
    const amenity = unwrap(
      await this.s.catalogue.confirmPhoto(
        actor,
        id,
        amenityId,
        photoId,
        { contentType: b.contentType, expectedVersion: b.version },
        meta,
      ),
    );
    return amenityView(amenity);
  }

  /** AMN-01: reorders or removes attached photos (the full new list, a subset of the attached photos). */
  @Put(':propertyId/amenities/:amenityId/photos')
  async orderPhotos(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(AmenityItemParams, { propertyId: id, amenityId });
    const b = parse(PhotoOrderBody, body);
    const amenity = unwrap(await this.s.catalogue.orderPhotos(actor, id, amenityId, b.photos, b.version, meta));
    return amenityView(amenity);
  }

  /** API-07: short-lived signed download link for an attached photo (consumers: bookable amenities only). */
  @Get(':propertyId/amenities/:amenityId/photos/:photoId/download-url')
  async photoLink(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('amenityId', ParseUuidV7Pipe) amenityId: string,
    @Param('photoId', ParseUuidV7Pipe) photoId: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(PhotoItemParams, { propertyId: id, amenityId, photoId });
    return unwrap(await this.s.catalogue.photoLink(actor, id, amenityId, photoId, meta));
  }
}
