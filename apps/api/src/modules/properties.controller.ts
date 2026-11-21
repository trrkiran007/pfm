import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  ArchiveBody,
  CreatePropertyBody,
  ListParamsSchema,
  PatchModulesBody,
  PatchPropertyBody,
  PatchSettingsBody,
  PatchTerminologyBody,
  ReadParamsSchema,
  z,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta } from '../http/decorators';
import { parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { propertyView } from './views';

const ListQuery = ListParamsSchema.extend({ status: z.enum(['active', 'archived']).optional() });

/** ORG-03, ORG-04, ORG-05 (flag), ORG-07 (flag), ORG-08, API-08. Ids are UUID v7 (H-2). */
@Controller({ path: 'properties', version: '1' })
export class PropertiesController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Get()
  async list(@CurrentActor() actor: Actor, @Query() q: unknown) {
    const p = parse(ListQuery, q);
    const r = unwrap(await this.s.tenancy.listProperties(actor, { limit: p.limit, cursor: p.cursor }, p.status));
    const include = parseList(p.include);
    const fields = parseList(p.fields);
    return { items: r.items.map((x) => shape(propertyView(x, include), fields)), pageInfo: pageInfo(r.nextCursor) };
  }

  @Post()
  async create(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    const { templateCode, ...input } = parse(CreatePropertyBody, body);
    return propertyView(
      unwrap(await this.s.tenancy.createProperty(actor, templateCode, input, meta)),
      new Set(['modules']),
    );
  }

  @Get(':propertyId')
  async get(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() q: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReadParamsSchema, q);
    return shape(
      propertyView(unwrap(await this.s.tenancy.getProperty(actor, id, meta)), parseList(p.include)),
      parseList(p.fields),
    );
  }

  @Patch(':propertyId')
  async update(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const { version, ...patch } = parse(PatchPropertyBody, body);
    return propertyView(unwrap(await this.s.tenancy.updateProperty(actor, id, patch, version, meta)), new Set());
  }

  @Get(':propertyId/settings')
  async settings(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    const p = unwrap(await this.s.tenancy.getProperty(actor, id, meta));
    return { version: p.version, settings: p.settings };
  }

  @Patch(':propertyId/settings')
  async updateSettings(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(PatchSettingsBody, body);
    const p = unwrap(await this.s.tenancy.updatePropertySettings(actor, id, b.settings as never, b.version, meta));
    return { version: p.version, settings: p.settings };
  }

  @Get(':propertyId/modules')
  async modules(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    const p = unwrap(await this.s.tenancy.getProperty(actor, id, meta));
    return { version: p.version, modules: p.modules };
  }

  @Patch(':propertyId/modules')
  async updateModules(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(PatchModulesBody, body);
    const p = unwrap(await this.s.tenancy.setPropertyModules(actor, id, b.modules, b.version, meta));
    return { version: p.version, modules: p.modules };
  }

  @Get(':propertyId/terminology')
  async terminology(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    const p = unwrap(await this.s.tenancy.getProperty(actor, id, meta));
    return { version: p.version, terminology: p.terminology };
  }

  @Patch(':propertyId/terminology')
  async updateTerminology(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const b = parse(PatchTerminologyBody, body);
    const p = unwrap(await this.s.tenancy.setPropertyTerminology(actor, id, b.terminology, b.version, meta));
    return { version: p.version, terminology: p.terminology };
  }

  @Post(':propertyId/archive')
  @HttpCode(200)
  async archive(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    return propertyView(
      unwrap(await this.s.tenancy.archiveProperty(actor, id, parse(ArchiveBody, body).version, meta)),
      new Set(),
    );
  }
}
