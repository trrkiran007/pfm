import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { parseAreaOrThrow } from './area';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  CreateStructureNodeBody,
  GenerateStructureBody,
  PatchStructureNodeBody,
  StructureLevelsBody,
  StructureNodeQuery,
  NodeParams,
  RegistryParams,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { levelsView, nodeView } from './registry-views';

/** PRP-01, PRP-09..13 and PRP-12 generation. Module `structure` (ORG-04), checked in the use case. */
@Controller({ path: 'properties', version: '1' })
export class StructureController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get(':propertyId/structure-levels')
  async levels(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    return levelsView(unwrap(await this.s.registry.getLevels(actor, id, meta)));
  }

  @Put(':propertyId/structure-levels')
  async setLevels(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(StructureLevelsBody, body);
    return levelsView(unwrap(await this.s.registry.setLevels(actor, id, b.levels, meta)));
  }

  @Get(':propertyId/structure-nodes')
  async listNodes(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(StructureNodeQuery, q);
    const views = unwrap(
      await this.s.registry.listNodes(
        actor,
        id,
        { ...(p.parentId ? { parentId: p.parentId } : {}), ...(p.level ? { level: p.level } : {}) },
        meta,
      ),
    );
    return { items: views.map(nodeView) };
  }

  @Post(':propertyId/structure-nodes')
  async createNode(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(CreateStructureNodeBody, body);
    const node = unwrap(
      await this.s.registry.createNode(
        actor,
        id,
        {
          name: b.name,
          ...(b.parentId !== undefined ? { parentId: b.parentId } : {}),
          ...(b.kind ? { kind: b.kind } : {}),
          ...(b.floorLabel ? { floorLabel: b.floorLabel } : {}),
          ...(b.area !== undefined ? { areaX100: b.area === null ? null : parseAreaOrThrow(b.area) } : {}),
        },
        meta,
      ),
    );
    return nodeView({ node, rolledUpAreaX100: node.areaX100 ?? 0n });
  }

  @Patch(':propertyId/structure-nodes/:nodeId')
  async updateNode(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('nodeId', ParseUuidV7Pipe) nodeId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(NodeParams, { propertyId: id, nodeId });
    const { version, ...b } = parse(PatchStructureNodeBody, body);
    const node = unwrap(
      await this.s.registry.updateNode(
        actor,
        id,
        nodeId,
        {
          ...(b.name !== undefined ? { name: b.name } : {}),
          ...(b.kind ? { kind: b.kind } : {}),
          ...(b.area !== undefined ? { areaX100: b.area === null ? null : parseAreaOrThrow(b.area) } : {}),
        },
        version,
        meta,
      ),
    );
    return nodeView({ node, rolledUpAreaX100: node.areaX100 ?? 0n });
  }

  @Post(':propertyId/structure-nodes/generate')
  @HttpCode(200)
  async generate(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(GenerateStructureBody, body);
    const input = {
      towerNodeId: b.towerNodeId,
      floors: b.floors,
      skipFloors: b.skipFloors ?? [],
      ...(b.kind ? { kind: b.kind } : {}),
      units: b.units
        ? {
            unitTypeId: b.units.unitTypeId,
            pattern: b.units.pattern,
            positionsPerFloor: b.units.positionsPerFloor,
            skipPositions: b.units.skipPositions ?? [],
          }
        : null,
    };
    const result = unwrap(await this.s.registry.generateStructure(actor, id, input, b.mode, meta));
    if (b.mode === 'apply')
      return {
        floorsToCreate: [],
        floorsExisting: [],
        skippedBasementFloors: [],
        codes: [],
        collisions: [],
        ...result,
      };
    return result;
  }
}
