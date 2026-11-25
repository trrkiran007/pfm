import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  CollectingEntityItemParams,
  CreateCollectingEntityBody,
  CreateNumberSeriesBody,
  ListParamsSchema,
  NumberSeriesItemParams,
  PatchBillingSettingsBody,
  PatchCollectingEntityBody,
  PatchParkingBillingBody,
  PatchNumberSeriesBody,
  ReadParamsSchema,
  ReceivablesParams,
  VersionOnlyBody,
} from '@propsquare/contracts';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { CurrentActor, Meta } from '../http/decorators';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { SERVICES, type AppServices } from '../composition/tokens';

/** API-08 projection of a typed view: the shape helper takes plain records. */
function project<T extends object>(value: T, fields: Set<string>): Partial<T> {
  return shape(value as unknown as Record<string, unknown>, fields) as Partial<T>;
}

/**
 * I4 slice 1 receivables: collecting entity (RWA-01, OQ-67, OQ-73), billing settings (BIL-04, ADM-04) and number series
 * (ADM-04, OQ-68, OQ-69). Controllers parse, call the use case and map the result; the rules and the permissions live
 * in the application layer (CLAUDE.md section 4). No document number is a lookup key (ADR-0008).
 */
@Controller({ path: 'properties', version: '1' })
export class ReceivablesController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  /** OQ-85: the request hash stored with the idempotency record is keyed; a body with bank details is never stored in clear. */
  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  /** RWA-01 / API-08: the collecting entities of the property, with status and masked bank details, one cursor page. */
  @Get(':propertyId/collecting-entities')
  async listEntities(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(ListParamsSchema, query);
    const page = unwrap(await this.s.receivables.entities.page(actor, id, { limit: q.limit, cursor: q.cursor }, meta));
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** RWA-01 / OQ-67: the first entity, or a change for the next local day. Idempotency-Key required (ADR-0007). */
  @Post(':propertyId/collecting-entities')
  @Idempotent({ hashedByController: true })
  async createEntity(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const b = parse(CreateCollectingEntityBody, body);
    const r = unwrap(
      await this.s.receivables.entities.create(
        actor,
        id,
        {
          legalName: b.legalName,
          taxRegistration: b.taxRegistration ?? null,
          bank: b.bank,
          effectiveFrom: b.effectiveFrom as LocalDate | undefined,
          invoicePrefix: b.invoicePrefix,
          openingPrefix: b.openingPrefix,
          replacesEntityId: b.replacesEntityId,
          replacesVersion: b.replacesVersion,
          idempotency: { key: idem.key, requestHash: this.keyedHash(req, body) },
        },
        meta,
      ),
    );
    return r.body;
  }

  @Get(':propertyId/collecting-entities/:entityId')
  async getEntity(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(CollectingEntityItemParams, params);
    const q = parse(ReadParamsSchema, query);
    const entity = unwrap(await this.s.receivables.entities.get(actor, p.propertyId, p.entityId, meta));
    return project(entity, parseList(q.fields));
  }

  /** RWA-01: edit while unused. Optimistic version in the body. */
  @Patch(':propertyId/collecting-entities/:entityId')
  async updateEntity(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(CollectingEntityItemParams, params);
    const b = parse(PatchCollectingEntityBody, body);
    return unwrap(
      await this.s.receivables.entities.update(
        actor,
        p.propertyId,
        p.entityId,
        {
          legalName: b.legalName,
          taxRegistration: b.taxRegistration,
          bank: b.bank,
          effectiveFrom: b.effectiveFrom as LocalDate | undefined,
        },
        b.version,
        meta,
      ),
    );
  }

  /** OQ-67: cancel a scheduled change before its date. */
  @Post(':propertyId/collecting-entities/:entityId/cancel-change')
  @HttpCode(200)
  async cancelChange(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(CollectingEntityItemParams, params);
    const b = parse(VersionOnlyBody, body);
    return unwrap(await this.s.receivables.entities.cancelChange(actor, p.propertyId, p.entityId, b.version, meta));
  }

  /** BIL-04: the billing settings of the property (BRD defaults until changed). */
  @Get(':propertyId/billing-settings')
  async getSettings(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(ReadParamsSchema, query);
    const settings = unwrap(await this.s.receivables.settings.view(actor, p.propertyId, meta));
    return project(settings, parseList(q.fields));
  }

  /** BIL-04 / ADM-04 / OQ-68: change the settings the patch names. */
  @Patch(':propertyId/billing-settings')
  async updateSettings(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const { version, ...patch } = parse(PatchBillingSettingsBody, body);
    return unwrap(await this.s.receivables.settings.update(actor, p.propertyId, patch, version, meta));
  }

  /** PRK-09 / OQ-76 (I4 slice 9): the parking charge of the property (flag prk.billing; 404 FEATURE_DISABLED when off). */
  @Get(':propertyId/parking-billing')
  async getParkingBilling(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(ReceivablesParams, params);
    return unwrap(await this.s.receivables.parking.get(actor, p.propertyId, meta));
  }

  /** PRK-09 / OQ-76: change the parking charge the patch names, at the stored version. */
  @Patch(':propertyId/parking-billing')
  async updateParkingBilling(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const { version, ...patch } = parse(PatchParkingBillingBody, body);
    return unwrap(await this.s.receivables.parking.update(actor, p.propertyId, patch, version, meta));
  }

  /** ADM-04 / API-08: the number series of the property, one cursor page. */
  @Get(':propertyId/number-series')
  async listSeries(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const q = parse(ListParamsSchema, query);
    const page = unwrap(
      await this.s.receivables.series.page(actor, p.propertyId, { limit: q.limit, cursor: q.cursor }, meta),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** OQ-84: open the current or next financial year's series. Idempotency-Key required (ADR-0007). */
  @Post(':propertyId/number-series')
  @Idempotent({ hashedByController: true })
  async openSeries(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const b = parse(CreateNumberSeriesBody, body);
    const r = unwrap(
      await this.s.receivables.series.open(
        actor,
        id,
        { collectingEntityId: b.collectingEntityId, series: b.series, financialYear: b.financialYear },
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** ADM-04 / OQ-68 / OQ-69: the prefix or next number, until the series first issues a number. */
  @Patch(':propertyId/number-series/:seriesId')
  async updateSeries(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(NumberSeriesItemParams, params);
    const b = parse(PatchNumberSeriesBody, body);
    return unwrap(
      await this.s.receivables.series.update(
        actor,
        p.propertyId,
        p.seriesId,
        { prefix: b.prefix, nextNumber: b.nextNumber },
        b.version,
        meta,
      ),
    );
  }
}
