import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  CreditItemParams,
  LotItemParams,
  OpeningImportItemParams,
  OpeningImportQuery,
  OpeningImportReadQuery,
  ReverseCreditBody,
  ReverseLotBody,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { CurrentActor, Meta } from '../http/decorators';
import { Idempotent, IdempotencyKey, requiredIdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { ImportBody } from './import-body';
import { parseList, shape } from '../http/shape';
import { ParseUuidV7Pipe } from '../http/uuid-v7.pipe';
import { SERVICES, type AppServices } from '../composition/tokens';

/** API-08 projection of a typed view: the shape helper takes plain records. */
function project<T extends object>(value: T, fields: Set<string>): Partial<T> {
  return shape(value as unknown as Record<string, unknown>, fields) as Partial<T>;
}

/** OQ-62: the reversal of one credit application (invoice:delete; Idempotency-Key; the reason is required). */
@Controller({ path: 'properties', version: '1' })
export class CreditController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  @Post(':propertyId/credit-applications/:applicationId/reverse')
  @HttpCode(200)
  @Idempotent({ hashedByController: true })
  async reverse(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(CreditItemParams, params);
    const b = parse(ReverseCreditBody, body);
    const r = unwrap(
      await this.s.receivables.credits.reverse(
        actor,
        p.propertyId,
        p.applicationId,
        b,
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }
}

/** OQ-74 / OQ-62: the reversal of one unused opening advance lot (invoice:delete; Idempotency-Key; reason required). */
@Controller({ path: 'properties', version: '1' })
export class AdvanceLotController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Post(':propertyId/advance-lots/:lotId/reverse')
  @HttpCode(200)
  @Idempotent({ hashedByController: true })
  async reverse(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(LotItemParams, params);
    const b = parse(ReverseLotBody, body);
    const r = unwrap(
      await this.s.receivables.lots.reverse(
        actor,
        p.propertyId,
        p.lotId,
        b,
        { key: idem.key, requestHash: this.s.receivables.requestHash({ method: req.method, route: req.path, body }) },
        meta,
      ),
    );
    return r.body;
  }
}

/** BIL-11: the opening-balance import. A dry run needs no key; a commit creates money and needs one. */
@Controller({ path: 'properties', version: '1' })
export class OpeningController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Post(':propertyId/opening-balances/import')
  async importBalances(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() query: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @Headers('idempotency-key') key: string | undefined,
    @Req() req: Request,
  ) {
    const { dryRun } = parse(OpeningImportQuery, query);
    const text = ImportBody(body);
    const dry = dryRun === 'true';
    const hash = this.s.receivables.requestHash({ method: req.method, route: req.path, body: text });
    const idem = dry ? undefined : { key: requiredIdempotencyKey(key), requestHash: hash };
    const r = unwrap(
      await this.s.receivables.openings.importFile(actor, id, text, { dryRun: dry }, { fileHash: hash, idem }, meta),
    );
    return r.body;
  }

  /** BIL-11 / API-08: one import with its row results; `fields` trims the answer. */
  @Get(':propertyId/opening-balances/imports/:importId')
  async getImport(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(OpeningImportItemParams, params);
    const q = parse(OpeningImportReadQuery, query);
    const imp = unwrap(await this.s.receivables.openings.get(actor, p.propertyId, p.importId, meta));
    // m3: the row results are left out unless the caller names them (include=rows).
    const { rows, ...summary } = imp;
    const body = parseList(q.include).has('rows') ? { ...summary, rows } : summary;
    return project(body, parseList(q.fields));
  }
}
