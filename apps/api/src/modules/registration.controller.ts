import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  ApproveJoinRequestBody,
  CreateFamilyInvitationBody,
  CreateJoinRequestBody,
  DecideFamilyInvitationBody,
  FamilyInvitationParams,
  FamilyInvitationsQuery,
  JoinCodeDisableBody,
  JoinRequestParams,
  JoinRequestsQuery,
  MyUnitParams,
  PatchResidencySettingsBody,
  RejectJoinRequestBody,
  RegistryParams,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { pageInfo } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { familyInvitationView, joinCodeView, joinRequestView } from './residency-views';

/** IAM-04 / OQ-23: the property join code (staff). Module `members`, permission `member:create`. */
@Controller({ path: 'properties', version: '1' })
export class JoinCodeController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get(':propertyId/join-code')
  async get(@CurrentActor() actor: Actor, @Param('propertyId', ParseUuidV7Pipe) id: string, @Meta() meta: RequestMeta) {
    parse(RegistryParams, { propertyId: id });
    return joinCodeView(unwrap(await this.s.registration.getJoinCode(actor, id, meta)));
  }

  @Post(':propertyId/join-code')
  @HttpCode(200)
  async issue(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    return joinCodeView(unwrap(await this.s.registration.issueJoinCode(actor, id, meta)));
  }

  @Post(':propertyId/join-code/disable')
  @HttpCode(200)
  async disable(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    const b = parse(JoinCodeDisableBody, body);
    return joinCodeView(unwrap(await this.s.registration.disableJoinCode(actor, id, b.version, meta)));
  }
}

/** IAM-04 / OQ-23: self-registration (any signed-in user, no tenant context) and staff review. */
@Controller({ version: '1' })
export class JoinRequestsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Post('join-requests')
  async create(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    const b = parse(CreateJoinRequestBody, body);
    const r = unwrap(
      await this.s.registration.submitJoinRequest(
        actor,
        {
          code: b.code,
          unitCode: b.unitCode ?? null,
          name: b.name,
          mobile: b.mobile ?? null,
          email: b.email ?? null,
        },
        meta,
      ),
    );
    return joinRequestView(r);
  }

  @Get('properties/:propertyId/join-requests')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    const p = parse(JoinRequestsQuery, q);
    const r = unwrap(
      await this.s.registration.listJoinRequests(
        actor,
        id,
        p.status ? { status: p.status } : {},
        { limit: p.limit, ...(p.cursor ? { cursor: p.cursor } : {}) },
        meta,
      ),
    );
    return { items: r.items.map(joinRequestView), pageInfo: pageInfo(r.nextCursor) };
  }

  @Post('properties/:propertyId/join-requests/:requestId/approve')
  @HttpCode(200)
  async approve(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('requestId', ParseUuidV7Pipe) requestId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(JoinRequestParams, { propertyId: id, requestId });
    const b = parse(ApproveJoinRequestBody, body);
    const r = unwrap(
      await this.s.registration.approveJoinRequest(
        actor,
        id,
        requestId,
        {
          version: b.version,
          occupancyType: b.occupancyType,
          ...(b.startDate ? { startDate: b.startDate } : {}),
        },
        meta,
      ),
    );
    return { joinRequest: joinRequestView(r.joinRequest), memberId: r.memberId, occupancyId: r.occupancyId };
  }

  @Post('properties/:propertyId/join-requests/:requestId/reject')
  @HttpCode(200)
  async reject(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('requestId', ParseUuidV7Pipe) requestId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(JoinRequestParams, { propertyId: id, requestId });
    const b = parse(RejectJoinRequestBody, body);
    return joinRequestView(
      unwrap(
        await this.s.registration.rejectJoinRequest(
          actor,
          id,
          requestId,
          { version: b.version, reason: b.reason },
          meta,
        ),
      ),
    );
  }
}

/** MEM-07: family invitations by the primary occupant (consumer) and by staff; residency settings (staff). */
@Controller({ version: '1' })
export class FamilyInvitationsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Post('me/units/:unitId/family-invitations')
  async create(
    @CurrentActor() actor: Actor,
    @Param('unitId', ParseUuidV7Pipe) unitId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(MyUnitParams, { unitId });
    const b = parse(CreateFamilyInvitationBody, body);
    const r = unwrap(
      await this.s.registration.createFamilyInvitation(
        actor,
        unitId,
        { name: b.name, mobile: b.mobile ?? null, email: b.email ?? null },
        meta,
      ),
    );
    return familyInvitationView(r.invitation);
  }

  @Get('properties/:propertyId/family-invitations')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    const p = parse(FamilyInvitationsQuery, q);
    const r = unwrap(
      await this.s.registration.listFamilyInvitations(
        actor,
        id,
        p.status ? { status: p.status } : {},
        { limit: p.limit, ...(p.cursor ? { cursor: p.cursor } : {}) },
        meta,
      ),
    );
    return { items: r.items.map(familyInvitationView), pageInfo: pageInfo(r.nextCursor) };
  }

  @Post('properties/:propertyId/family-invitations/:invitationId/approve')
  @HttpCode(200)
  async approve(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('invitationId', ParseUuidV7Pipe) invitationId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(FamilyInvitationParams, { propertyId: id, invitationId });
    const b = parse(DecideFamilyInvitationBody, body);
    const r = unwrap(await this.s.registration.approveFamilyInvitation(actor, id, invitationId, b.version, meta));
    return {
      invitation: familyInvitationView(r.invitation),
      memberId: r.memberId,
      occupancyId: r.occupancyId,
    };
  }

  @Post('properties/:propertyId/family-invitations/:invitationId/reject')
  @HttpCode(200)
  async reject(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('invitationId', ParseUuidV7Pipe) invitationId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(FamilyInvitationParams, { propertyId: id, invitationId });
    const b = parse(DecideFamilyInvitationBody, body);
    return familyInvitationView(
      unwrap(await this.s.registration.rejectFamilyInvitation(actor, id, invitationId, b.version, meta)),
    );
  }

  @Get('properties/:propertyId/residency-settings')
  async settings(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    return unwrap(await this.s.registration.getResidencySettings(actor, id, meta));
  }

  @Patch('properties/:propertyId/residency-settings')
  async updateSettings(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    const b = parse(PatchResidencySettingsBody, body);
    return unwrap(await this.s.registration.updateResidencySettings(actor, id, b, meta));
  }
}
