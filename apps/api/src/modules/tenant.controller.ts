import { Body, Controller, Get, Header, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  InviteBody,
  ShareInvitationBody,
  ListParamsSchema,
  LogoUploadBody,
  PatchTenantBody,
  ReadParamsSchema,
  TenantUsersQuery,
  z,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { NO_STORE, parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { planView, tenantView } from './views';

const UsersQuery = TenantUsersQuery;
const InvitationsQuery = ListParamsSchema.extend({
  status: z.enum(['pending', 'accepted', 'revoked', 'expired']).optional(),
});

/** ORG-02, ORG-06, IAM-03, IAM-04, IAM-05, IAM-09 for the active tenant (from the token). */
@Controller({ path: 'tenant', version: '1' })
export class TenantController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get()
  async get(@CurrentActor() actor: Actor, @Query() q: unknown, @Meta() meta: RequestMeta) {
    const p = parse(ReadParamsSchema, q);
    return shape(
      await tenantView(unwrap(await this.s.tenancy.getTenant(actor, meta)), this.s.uploads),
      parseList(p.fields),
    );
  }

  @Patch()
  async update(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    const { version, ...patch } = parse(PatchTenantBody, body);
    return tenantView(unwrap(await this.s.tenancy.updateTenant(actor, patch, version, meta)), this.s.uploads);
  }

  @Post('logo-upload-url')
  @HttpCode(200)
  async logo(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.tenancy.requestLogoUpload(actor, parse(LogoUploadBody, body).contentType, meta));
  }

  @Get('usage')
  async usage(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta) {
    const r = unwrap(await this.s.tenancy.getUsage(actor, meta));
    return { plan: planView(r.plan), limits: r.limits, usage: r.usage };
  }

  @Get('users')
  async users(@CurrentActor() actor: Actor, @Query() q: unknown, @Meta() meta: RequestMeta) {
    const p = parse(UsersQuery, q);
    const r = unwrap(
      await this.s.access.listUsers(
        actor,
        { limit: p.limit, cursor: p.cursor },
        { staffOnly: p.includeConsumers !== 'true' },
        meta,
      ),
    );
    return {
      items: r.items.map((u) => ({
        ...u,
        assignments: u.assignments.map((a) => ({ id: a.id, role: a.role, propertyId: a.propertyId, status: a.status })),
      })),
      pageInfo: pageInfo(r.nextCursor),
    };
  }

  @Post('users/:userId/deactivate')
  @HttpCode(200)
  async deactivate(
    @CurrentActor() actor: Actor,
    @Param('userId', ParseUuidV7Pipe) userId: string,
    @Meta() meta: RequestMeta,
  ) {
    return unwrap(await this.s.access.deactivate(actor, userId, meta));
  }

  @Get('invitations')
  async invitations(@CurrentActor() actor: Actor, @Query() q: unknown, @Meta() meta: RequestMeta) {
    const p = parse(InvitationsQuery, q);
    const r = unwrap(await this.s.access.listInvitations(actor, { limit: p.limit, cursor: p.cursor }, p.status, meta));
    return { items: r.items, pageInfo: pageInfo(r.nextCursor) };
  }

  /** R64 m4 (I7 slice 9 fix pass): one invitation for the share screen (staff:read; outside scope is 404, logged). */
  @Get('invitations/:invitationId')
  async invitation(
    @CurrentActor() actor: Actor,
    @Param('invitationId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReadParamsSchema, q);
    return shape({ ...unwrap(await this.s.access.getInvitation(actor, id, meta)) }, parseList(p.fields));
  }

  @Post('invitations')
  @Header('Cache-Control', NO_STORE)
  async invite(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.access.invite(actor, parse(InviteBody, body), meta));
  }

  @Post('invitations/:invitationId/revoke')
  @HttpCode(200)
  async revoke(
    @CurrentActor() actor: Actor,
    @Param('invitationId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    return unwrap(await this.s.access.revoke(actor, id, meta));
  }

  /** R34 (M5): a fresh token for a pending mobile invitation, shared in person (returned once). */
  @Post('invitations/:invitationId/share')
  @Header('Cache-Control', NO_STORE)
  @HttpCode(200)
  async share(
    @CurrentActor() actor: Actor,
    @Param('invitationId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    return unwrap(await this.s.access.shareInvitation(actor, id, parse(ShareInvitationBody, body), meta));
  }
}
