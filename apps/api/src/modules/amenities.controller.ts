import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  AmenityItemParams,
  AmenityListQuery,
  AvailabilityQuery,
  BlackoutBody,
  BlackoutItemParams,
  CancellationPolicyBody,
  CreateAmenityBody,
  PatchAmenityBody,
  PriceRulesBody,
  ScheduleBody,
} from '@propsquare/contracts';
import { parseHhmm, type WeeklyWindow, type Weekday } from '@propsquare/domain-bookings';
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
          ...(b.photos ? { photos: b.photos } : {}),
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
    const saved = unwrap(await this.s.catalogue.setSchedule(actor, id, amenityId, windows, meta));
    return { windows: saved.map(windowView) };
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
        },
        meta,
      ),
    );
    return priceView(saved);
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
    const tiers = unwrap(await this.s.catalogue.setCancellationPolicy(actor, id, amenityId, b.tiers, meta));
    return { tiers: tiersView(tiers) };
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
}
