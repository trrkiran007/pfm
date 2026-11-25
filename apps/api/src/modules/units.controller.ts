import { Body, Controller, Get, Header, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  CreateUnitBody,
  CreateUnitTypeBody,
  ImportQuery,
  ListUnitsQuery,
  PatchUnitBody,
  PatchUnitTypeBody,
  RegistryParams,
  UnitParams,
  UnitTypeParams,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { ImportBody } from './import-body';
import { unitDetailView, unitTypeView, unitView } from './registry-views';

/** PRP-02..07, PRP-14: unit types, units, CSV import and template. Module `structure` (ORG-04). */
@Controller({ path: 'properties', version: '1' })
export class UnitsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get(':propertyId/unit-types')
  async listTypes(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    const items = unwrap(await this.s.registry.listUnitTypes(actor, id, meta));
    return { items: items.map(unitTypeView) };
  }

  @Post(':propertyId/unit-types')
  async createType(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(CreateUnitTypeBody, body);
    return unitTypeView(
      unwrap(
        await this.s.registry.createUnitType(
          actor,
          id,
          { name: b.name, kind: b.kind, defaultFeePlanId: b.defaultFeePlanId ?? null },
          meta,
        ),
      ),
    );
  }

  @Patch(':propertyId/unit-types/:unitTypeId')
  async updateType(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('unitTypeId', ParseUuidV7Pipe) typeId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(UnitTypeParams, { propertyId: id, unitTypeId: typeId });
    const { version, ...b } = parse(PatchUnitTypeBody, body);
    return unitTypeView(unwrap(await this.s.registry.updateUnitType(actor, id, typeId, { ...b }, version, meta)));
  }

  @Get(':propertyId/units')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ListUnitsQuery, q);
    const r = unwrap(
      await this.s.registry.listUnits(
        actor,
        id,
        {
          ...(p.code ? { code: p.code } : {}),
          ...(p.structureNodeId ? { structureNodeId: p.structureNodeId } : {}),
          ...(p.unitTypeId ? { unitTypeId: p.unitTypeId } : {}),
          ...(p.status ? { status: p.status } : {}),
          ...(p.occupantName ? { occupantName: p.occupantName } : {}),
        },
        { limit: p.limit, ...(p.cursor ? { cursor: p.cursor } : {}) },
        meta,
      ),
    );
    const fields = parseList(p.fields);
    return { items: r.items.map((u) => shape(unitView(u), fields)), pageInfo: pageInfo(r.nextCursor) };
  }

  /** PRP-04: declared before `units/:unitId` so the template path is never read as an id. */
  @Get(':propertyId/units/import-template')
  @Header('content-type', 'text/csv; charset=utf-8')
  async template(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(RegistryParams, { propertyId: id });
    return unwrap(await this.s.registry.unitImportTemplate(actor, id, meta));
  }

  /** PRP-04: CSV body (text/csv, up to 2 MB). `dryRun=true` validates and writes nothing. */
  @Post(':propertyId/units/import')
  @HttpCode(200)
  async importUnits(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const { dryRun } = parse(ImportQuery, q);
    return unwrap(await this.s.registry.importUnits(actor, id, ImportBody(body), dryRun === 'true', meta));
  }

  @Post(':propertyId/units')
  async create(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(CreateUnitBody, body);
    const unit = unwrap(
      await this.s.registry.createUnitRecord(
        actor,
        id,
        {
          code: b.code,
          unitTypeId: b.unitTypeId,
          structureNodeId: b.structureNodeId,
          area: b.area ?? null,
          areaUom: b.areaUom ?? null,
          bedrooms: b.bedrooms ?? null,
          ...(b.status ? { status: b.status } : {}),
          ...(b.customAttributes ? { customAttributes: b.customAttributes } : {}),
          parentUnitId: b.parentUnitId ?? null,
        },
        meta,
      ),
    );
    return unitView(unit);
  }

  @Get(':propertyId/units/:unitId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('unitId', ParseUuidV7Pipe) unitId: string,
    @Meta() meta: RequestMeta,
  ) {
    parse(UnitParams, { propertyId: id, unitId });
    const d = unwrap(await this.s.registry.getUnitDetail(actor, id, unitId, meta));
    return unitDetailView(d.unit, d.occupants, d.occupantsVisible, d.invoices, d.invoicesVisible, d.invoicesHasMore);
  }

  @Patch(':propertyId/units/:unitId')
  async update(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Param('unitId', ParseUuidV7Pipe) unitId: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    parse(UnitParams, { propertyId: id, unitId });
    const { version, area, ...rest } = parse(PatchUnitBody, body);
    const unit = unwrap(
      await this.s.registry.updateUnitRecord(
        actor,
        id,
        unitId,
        { ...rest, ...(area !== undefined ? { area } : {}) },
        version,
        meta,
      ),
    );
    return unitView(unit);
  }
}
