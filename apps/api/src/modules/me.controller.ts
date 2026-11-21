import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Put } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import { ChangePasswordBody, PatchMemberBody } from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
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
