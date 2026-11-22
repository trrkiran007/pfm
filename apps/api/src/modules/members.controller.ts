import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  CreateMemberBody,
  CreateOccupancyBody,
  EndOccupancyBody,
  ImportMembersQuery,
  ListMembersQuery,
  MemberParams,
  MemberStatusBody,
  OccupancyParams,
  PatchMemberBody,
  PrimaryContactBody,
  RegistryParams,
  UnitParams,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { pageInfo } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { ImportBody } from './import-body';
import { memberView, occupancyView } from './residency-views';

/** MEM-01..09: members, occupancy and primary contacts. Module `members` (ORG-04), checked in the use case. */
@Controller({ path: 'properties', version: '1' })
export class MembersController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get(':propertyId/members')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ListMembersQuery, q);
    const r = unwrap(
      await this.s.residency.listMembers(
        actor,
        id,
        { ...(p.q ? { q: p.q } : {}), ...(p.status ? { status: p.status } : {}) },
        { limit: p.limit, ...(p.cursor ? { cursor: p.cursor } : {}) },
        meta,
      ),
    );
    return { items: r.items.map(memberView), pageInfo: pageInfo(r.nextCursor) };
  }

  /** MEM-05: declared before `members/:memberId` so the import path is never read as an id. */
  @Post(':propertyId/members/import')
  @HttpCode(200)
  async importMembers(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    const { dryRun, invite } = parse(ImportMembersQuery, q);
    return unwrap(
      await this.s.residency.importMembers(
        actor,
        id,
        ImportBody(body),
        { dryRun: dryRun === 'true', invite: invite === 'true' },
        meta,
      ),
    );
  }

  @Post(':propertyId/members')
  async create(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(CreateMemberBody, body);
    const m = unwrap(
      await this.s.residency.createMember(
        actor,
        id,
        {
          name: b.name,
          mobile: b.mobile ?? null,
          email: b.email ?? null,
          ...(b.preferredLanguage ? { preferredLanguage: b.preferredLanguage } : {}),
          ...(b.notificationPrefs ? { notificationPrefs: b.notificationPrefs } : {}),
          memberNo: b.memberNo ?? null,
        },
        meta,
      ),
    );
    return memberView(m);
  }

  @Get(':propertyId/members/:memberId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('memberId', ParseUuidV7Pipe) memberId: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(MemberParams, { propertyId: id, memberId });
    return memberView(unwrap(await this.s.residency.getMember(actor, id, memberId, meta)));
  }

  @Patch(':propertyId/members/:memberId')
  async update(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('memberId', ParseUuidV7Pipe) memberId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(MemberParams, { propertyId: id, memberId });
    const { version, ...patch } = parse(PatchMemberBody, body);
    return memberView(unwrap(await this.s.residency.updateMember(actor, id, memberId, patch, version, meta)));
  }

  @Post(':propertyId/members/:memberId/status')
  @HttpCode(200)
  async status(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('memberId', ParseUuidV7Pipe) memberId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(MemberParams, { propertyId: id, memberId });
    const b = parse(MemberStatusBody, body);
    return memberView(
      unwrap(await this.s.residency.changeMemberStatus(actor, id, memberId, b.status, b.version, meta)),
    );
  }

  @Get(':propertyId/units/:unitId/occupancies')
  async occupancies(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('unitId', ParseUuidV7Pipe) unitId: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(UnitParams, { propertyId: id, unitId });
    const items = unwrap(await this.s.residency.listOccupancies(actor, id, unitId, meta));
    return { items: items.map(occupancyView) };
  }

  @Post(':propertyId/units/:unitId/occupancies')
  async addOccupancy(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('unitId', ParseUuidV7Pipe) unitId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(UnitParams, { propertyId: id, unitId });
    const b = parse(CreateOccupancyBody, body);
    const o = unwrap(
      await this.s.residency.addOccupancy(
        actor,
        id,
        unitId,
        {
          memberId: b.memberId,
          type: b.type,
          startDate: b.startDate,
          endDate: b.endDate ?? null,
          isPrimary: b.isPrimary,
        },
        meta,
      ),
    );
    return occupancyView(o);
  }

  /** MEM-06: move-out. */
  @Post(':propertyId/occupancies/:occupancyId/end')
  @HttpCode(200)
  async endOccupancy(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('occupancyId', ParseUuidV7Pipe) occupancyId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(OccupancyParams, { propertyId: id, occupancyId });
    const b = parse(EndOccupancyBody, body);
    return occupancyView(
      unwrap(await this.s.residency.endOccupancy(actor, id, occupancyId, b.endDate, b.version, meta)),
    );
  }

  /** MEM-03: changes the primary billing contact of a unit; returns the occupancies it touched. */
  @Post(':propertyId/units/:unitId/primary-contact')
  @HttpCode(200)
  async changePrimary(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('unitId', ParseUuidV7Pipe) unitId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(UnitParams, { propertyId: id, unitId });
    const b = parse(PrimaryContactBody, body);
    const items = unwrap(
      await this.s.residency.changePrimaryContact(
        actor,
        id,
        unitId,
        {
          memberId: b.memberId,
          effectiveDate: b.effectiveDate,
          occupancyId: b.occupancyId ?? null,
          ...(b.occupancyType ? { occupancyType: b.occupancyType } : {}),
        },
        meta,
      ),
    );
    return { items: items.map(occupancyView) };
  }
}
