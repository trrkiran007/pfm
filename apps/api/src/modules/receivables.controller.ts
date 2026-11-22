import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  CollectingEntityItemParams,
  CreateCollectingEntityBody,
  NumberSeriesItemParams,
  PatchBillingSettingsBody,
  PatchCollectingEntityBody,
  PatchNumberSeriesBody,
  ReceivablesParams,
  VersionOnlyBody,
} from '@propsquare/contracts';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { CurrentActor, Meta } from '../http/decorators';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { SERVICES, type AppServices } from '../composition/tokens';

/**
 * I4 slice 1 receivables: collecting entity (RWA-01, OQ-67, OQ-73), billing settings (BIL-04, ADM-04) and number series
 * (ADM-04, OQ-68, OQ-69). Controllers parse, call the use case and map the result; the rules and the permissions live
 * in the application layer (CLAUDE.md section 4). No document number is a lookup key (ADR-0008).
 */
@Controller({ path: 'properties', version: '1' })
export class ReceivablesController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  /** RWA-01: the collecting entities of the property, with status and masked bank details. */
  @Get(':propertyId/collecting-entities')
  async listEntities(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Meta() meta: RequestMeta,
  ) {
    return { items: unwrap(await this.s.receivables.entities.list(actor, id, meta)) };
  }

  /** RWA-01 / OQ-67: the first entity, or a change for the next local day. Idempotency-Key required (ADR-0007). */
  @Post(':propertyId/collecting-entities')
  @Idempotent()
  async createEntity(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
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
          idempotency: { key: idem.key, requestHash: idem.requestHash },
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
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(CollectingEntityItemParams, params);
    return unwrap(await this.s.receivables.entities.get(actor, p.propertyId, p.entityId, meta));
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
  async getSettings(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(ReceivablesParams, params);
    return unwrap(await this.s.receivables.settings.get(actor, p.propertyId, meta));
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

  /** ADM-04: the number series of the property. */
  @Get(':propertyId/number-series')
  async listSeries(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(ReceivablesParams, params);
    return { items: unwrap(await this.s.receivables.series.list(actor, p.propertyId, meta)) };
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
