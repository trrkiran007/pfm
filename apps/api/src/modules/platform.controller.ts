import { Body, Controller, Get, Inject, Param, Post, Put, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import { ListParamsSchema, ProvisionTenantBody, SetFlagBody } from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { pageInfo } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { planView, templateView } from './views';

/** ADM-05 platform admin console (platform scope only; tenant data only via support sessions, I8). */
@Controller({ path: 'platform', version: '1' })
export class PlatformController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get('tenants')
  async list(@CurrentActor() actor: Actor, @Query() q: unknown) {
    const p = parse(ListParamsSchema, q);
    const r = unwrap(await this.s.tenancy.listTenants(actor, { limit: p.limit, cursor: p.cursor }));
    return { items: r.items, pageInfo: pageInfo(r.nextCursor) };
  }

  @Post('tenants')
  async provision(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    const r = unwrap(await this.s.tenancy.provisionTenant(actor, parse(ProvisionTenantBody, body), meta));
    const t = r.tenant;
    return {
      tenant: {
        id: t.id,
        legalName: t.legalName,
        planId: t.planId,
        status: t.status,
        country: t.country,
        createdAt: new Date().toISOString(),
      },
      invitation: r.invitation.ok
        ? { ok: true, invitationId: r.invitation.value.invitationId, errorCode: null }
        : { ok: false, invitationId: null, errorCode: r.invitation.error.code },
    };
  }

  @Get('tenants/:tenantId')
  async detail(@CurrentActor() actor: Actor, @Param('tenantId', ParseUuidV7Pipe) tenantId: string) {
    const r = unwrap(await this.s.tenancy.platformTenantDetail(actor, tenantId));
    return { tenant: r.tenant, plan: r.plan ? planView(r.plan) : null, limits: r.limits, usage: r.usage };
  }

  @Get('plans')
  async plans(@CurrentActor() actor: Actor) {
    return { items: unwrap(await this.s.tenancy.listPlans(actor)).map(planView) };
  }

  @Get('templates')
  async templates(@CurrentActor() actor: Actor) {
    return { items: unwrap(await this.s.tenancy.listTemplates(actor)).map(templateView) };
  }

  @Get('feature-flags')
  async flags(@CurrentActor() actor: Actor) {
    return { flags: unwrap(await this.s.tenancy.platformFlags(actor)) };
  }

  @Put('feature-flags')
  async setFlag(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    const b = parse(SetFlagBody, body);
    return { flags: unwrap(await this.s.tenancy.setFlag(actor, b.key, b.enabled, b.tenantId ?? null, meta)) };
  }
}
