import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Put, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import { ChangePasswordBody, MyBookingQuery, MyBookingsQuery, PatchMemberBody } from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { ApiError } from '../http/api-error';
import { parseList, shape } from '../http/shape';
import { bookingPageOut, bookingView } from './bookings-views';
import { memberView } from './residency-views';

/** Consumer-facing and personal reads live under /me (section 11): never another person's ids. */
@Controller({ path: 'me', version: '1' })
export class MeController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get()
  async me(@CurrentActor() actor: Actor) {
    const user = await this.s.identityQueries.profile(actor.userId);
    if (!user) return unwrap({ ok: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
    return {
      user,
      context: {
        tenantId: actor.activeTenantId,
        propertyId: actor.activePropertyId,
        scope: actor.isPlatformAdmin && !actor.activeTenantId ? 'platform' : 'tenant',
      },
      grants: actor.grants,
      isPlatformAdmin: actor.isPlatformAdmin,
    };
  }

  /** BR-ACC-02: units where the signed-in user holds an active occupancy today. */
  @Get('units')
  async myUnits(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta) {
    return { items: unwrap(await this.s.residency.myUnits(actor, meta)) };
  }

  /** MEM-08: the member profile of the signed-in user in the active property (or the first one). */
  @Get('profile')
  async myProfile(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta) {
    return memberView(unwrap(await this.s.residency.myProfile(actor, meta)));
  }

  /** MEM-08: edit own contact details and notification preferences; `version` guards the update. */
  @Patch('profile')
  async updateMyProfile(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    const { version, ...patch } = parse(PatchMemberBody, body);
    return memberView(unwrap(await this.s.residency.updateMyProfile(actor, patch, version, meta)));
  }

  /** BKG-09: the consumer's upcoming or past bookings in one property (propertyId defaults to the active one). */
  @Get('bookings')
  async myBookings(@CurrentActor() actor: Actor, @Query() q: unknown, @Meta() meta: RequestMeta) {
    const query = parse(MyBookingsQuery, q);
    return bookingPageOut(
      unwrap(
        await this.s.bookings.listMine(
          actor,
          {
            when: query.when,
            limit: query.limit,
            cursor: query.cursor,
            propertyId: query.propertyId,
          },
          meta,
        ),
      ),
      // API-08 (I6 slice 3): `fields` trims each booking; `include` names nothing yet.
      parseList(query.fields),
    );
  }

  /** BKG-09: one of the consumer's own bookings; anything else is 404. */
  @Get('bookings/:bookingId')
  async myBooking(
    @CurrentActor() actor: Actor,
    @Param('bookingId', ParseUuidV7Pipe) bookingId: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const query = parse(MyBookingQuery, q);
    const propertyId = query.propertyId ?? actor.activePropertyId;
    if (!propertyId)
      throw new ApiError(400, 'VALIDATION_FAILED', 'Validation failed', [
        { field: 'propertyId', message: 'choose a property, or sign in to one' },
      ]);
    return shape(
      bookingView(unwrap(await this.s.bookings.getMine(actor, propertyId, bookingId, meta))),
      parseList(query.fields),
    );
  }

  /** IAM-06 / ORG-08: tenants and properties the user can switch to, with display names. */
  @Get('contexts')
  async contexts(@CurrentActor() actor: Actor) {
    const r = unwrap(await this.s.auth.contexts(actor));
    const contexts = await Promise.all(
      r.contexts.map(async (c) => {
        const [tenant, properties] = await Promise.all([
          this.s.tenancyQueries.getTenantBrief(c.tenantId),
          this.s.tenancyQueries.getProperties(c.tenantId, c.tenantWide ? null : c.propertyIds),
        ]);
        return {
          tenant: { id: c.tenantId, name: tenant?.legalName ?? '' },
          tenantWide: c.tenantWide,
          roles: c.roles,
          properties: properties.map((p) => ({ id: p.id, name: p.name, status: p.status })),
        };
      }),
    );
    return { contexts, platformAdmin: r.platformAdmin };
  }

  @Get('sessions')
  async sessions(@CurrentActor() actor: Actor) {
    return { items: unwrap(await this.s.auth.listSessions(actor)) };
  }

  @Delete('sessions/:sessionId')
  @HttpCode(200)
  async revokeSession(
    @CurrentActor() actor: Actor,
    @Param('sessionId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    unwrap(await this.s.auth.revokeSessionById(actor, id, meta));
    return { ok: true as const };
  }

  @Get('devices')
  async devices(@CurrentActor() actor: Actor) {
    const list = unwrap(await this.s.auth.listDevices(actor));
    return {
      items: list.map((d) => ({
        id: d.id,
        platform: d.platform,
        appVersion: d.appVersion,
        name: d.name,
        createdAt: d.createdAt.toISOString(),
        lastSeenAt: d.lastSeenAt.toISOString(),
      })),
    };
  }

  @Delete('devices/:deviceId')
  @HttpCode(200)
  async revokeDevice(
    @CurrentActor() actor: Actor,
    @Param('deviceId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    return unwrap(await this.s.auth.revokeDevice(actor, id, meta));
  }

  @Put('password')
  @HttpCode(200)
  async password(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    const b = parse(ChangePasswordBody, body);
    unwrap(await this.s.auth.changePassword(actor, b.currentPassword ?? null, b.newPassword, meta));
    return { ok: true as const };
  }
}
