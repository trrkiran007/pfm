import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  AllotmentParams,
  CreateAllotmentBody,
  ConfirmDrawBody,
  DrawParams,
  EntitlementsBody,
  GenerateSpacesBody,
  ImportQuery,
  ListAllotmentsQuery,
  ListSpacesQuery,
  PatchSpaceBody,
  PreviewDrawBody,
  ReleaseAllotmentBody,
  SwapAllotmentsBody,
  UnitParams,
} from '@propsquare/contracts';
import type { GenerationPlan } from '@propsquare/application-property-registry';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { pageInfo } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { ImportBody } from './import-body';
import { allotmentView, drawView, spaceView } from './registry-views';

/** PRK-01..08, PRK-10. Module `parking` (ORG-04, enforced in the use case after authorisation). */
@Controller({ path: 'properties', version: '1' })
export class ParkingController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get(':propertyId/parking/spaces')
  async spaces(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ListSpacesQuery, q);
    const r = unwrap(
      await this.s.registry.listSpaces(
        actor,
        id,
        {
          ...(p.status ? { status: p.status } : {}),
          ...(p.servingTowerId ? { servingTowerId: p.servingTowerId } : {}),
        },
        { limit: p.limit, ...(p.cursor ? { cursor: p.cursor } : {}) },
        meta,
      ),
    );
    return { items: r.items.map(spaceView), pageInfo: pageInfo(r.nextCursor) };
  }

  @Post(':propertyId/parking/spaces/generate')
  @HttpCode(200)
  async generateSpaces(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(GenerateSpacesBody, body);
    const input = {
      towerNodeIds: b.towerNodeIds,
      levels: b.levels,
      skipLevels: b.skipLevels ?? [],
      unitTypeId: b.unitTypeId,
      pattern: b.pattern,
      positionsPerLevel: b.positionsPerLevel,
      skipPositions: b.skipPositions ?? [],
      ...(b.defaults ? { defaults: b.defaults } : {}),
    };
    const result = unwrap(await this.s.registry.generateSpaces(actor, id, input, b.mode, meta));
    if (b.mode === 'apply') {
      return {
        codes: [],
        collisions: [],
        skippedNonBasementFloors: [],
        created: (result as { created: number }).created,
      };
    }
    const plan = result as GenerationPlan;
    return {
      codes: plan.codes,
      collisions: plan.collisions,
      skippedNonBasementFloors: [...plan.skippedBasementFloors],
    };
  }

  @Patch(':propertyId/parking/spaces/:unitId')
  async updateSpace(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('unitId', ParseUuidV7Pipe) unitId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(UnitParams, { propertyId: id, unitId });
    const { version, ...b } = parse(PatchSpaceBody, body);
    const r = unwrap(
      await this.s.registry.updateSpace(
        actor,
        id,
        unitId,
        {
          ...(b.lock !== undefined ? { lock: b.lock } : {}),
          ...(b.unlock ? { unlock: true } : {}),
          ...(b.attributes ? { attributes: b.attributes } : {}),
          ...(b.servingTowerIds ? { servingTowerIds: b.servingTowerIds } : {}),
        },
        version,
        meta,
      ),
    );
    return spaceView(r);
  }

  @Put(':propertyId/parking/entitlements')
  async entitlements(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(EntitlementsBody, body);
    return { entitlements: unwrap(await this.s.registry.setEntitlements(actor, id, b.entitlements, meta)) };
  }

  @Get(':propertyId/parking/allotments')
  async allotments(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ListAllotmentsQuery, q);
    const r = unwrap(
      await this.s.registry.listAllotments(
        actor,
        id,
        { activeOnly: p.activeOnly === 'true', ...(p.unitId ? { unitId: p.unitId } : {}) },
        { limit: p.limit, ...(p.cursor ? { cursor: p.cursor } : {}) },
        meta,
      ),
    );
    return { items: r.items.map(allotmentView), pageInfo: pageInfo(r.nextCursor) };
  }

  @Post(':propertyId/parking/allotments')
  async allot(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(CreateAllotmentBody, body);
    return allotmentView(
      unwrap(
        await this.s.registry.allot(
          actor,
          id,
          { spaceUnitId: b.spaceUnitId, unitId: b.unitId, reason: b.reason ?? null },
          meta,
        ),
      ),
    );
  }

  /** PRK-08: declared before the release route; `swap` is a fixed segment, not an allotment id. */
  @Post(':propertyId/parking/allotments/swap')
  @HttpCode(200)
  async swap(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(SwapAllotmentsBody, body);
    const items = unwrap(await this.s.registry.swap(actor, id, b, meta));
    return { items: items.map(allotmentView) };
  }

  @Post(':propertyId/parking/allotments/:allotmentId/release')
  @HttpCode(200)
  async release(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('allotmentId', ParseUuidV7Pipe) allotmentId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(AllotmentParams, { propertyId: id, allotmentId });
    const b = parse(ReleaseAllotmentBody, body);
    return allotmentView(
      unwrap(
        await this.s.registry.release(
          actor,
          id,
          allotmentId,
          { reason: b.reason, transferToUnitId: b.transferToUnitId ?? null },
          meta,
        ),
      ),
    );
  }

  /** PRK-06: CSV body (text/csv, up to 2 MB) with spaceCode and flatCode. */
  @Post(':propertyId/parking/allotments/import')
  @HttpCode(200)
  async importAllotments(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const { dryRun } = parse(ImportQuery, q);
    return unwrap(await this.s.registry.importAllotments(actor, id, ImportBody(body), dryRun === 'true', meta));
  }

  @Post(':propertyId/parking/draws')
  async previewDraw(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(PreviewDrawBody, body);
    const run = unwrap(
      await this.s.registry.previewDraw(
        actor,
        id,
        { towerIds: b.towerIds, seed: b.seed ?? null, excludedUnitIds: b.excludedUnitIds ?? [] },
        meta,
      ),
    );
    return drawView(run);
  }

  @Get(':propertyId/parking/draws/:runId')
  async getDraw(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('runId', ParseUuidV7Pipe) runId: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(DrawParams, { propertyId: id, runId });
    return drawView(unwrap(await this.s.registry.getDraw(actor, id, runId, meta)));
  }

  @Post(':propertyId/parking/draws/:runId/confirm')
  @HttpCode(200)
  async confirmDraw(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('runId', ParseUuidV7Pipe) runId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(DrawParams, { propertyId: id, runId });
    const b = parse(ConfirmDrawBody, body);
    return drawView(
      unwrap(await this.s.registry.confirmDraw(actor, id, runId, { excludedUnitIds: b.excludedUnitIds ?? [] }, meta)),
    );
  }
}
