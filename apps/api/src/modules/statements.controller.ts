import { Body, Controller, Get, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  AccountItemParams,
  StatementExportItemParams,
  StatementQuery,
  StatementRangeBody,
  ReadParamsSchema,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { CurrentActor, Meta } from '../http/decorators';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { parseList, shape } from '../http/shape';
import { SERVICES, type AppServices } from '../composition/tokens';

/** API-08 projection of a typed view: the shape helper takes plain records. */
function project<T extends object>(value: T, fields: Set<string>): Partial<T> {
  return shape(value as unknown as Record<string, unknown>, fields) as Partial<T>;
}

/**
 * I4 slice 7 part 4 (BIL-13, API-07): the statement of an account and its rendered exports, for staff. Controllers parse,
 * call the use case and map the result; the permission, the range and the idempotency rules live in the application layer.
 * The dates are property-local; no document number appears in a path, a query or a body (ADR-0008).
 */
@Controller({ path: 'properties', version: '1' })
export class StatementsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  /** OQ-85 / ADR-0007: the keyed request hash of a receivables write; the presentation layer never holds the key. */
  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  /** BIL-13: the statement of one account between two property-local dates (366 days at most, inclusive). */
  @Get(':propertyId/accounts/:accountId/statement')
  async statement(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(AccountItemParams, params);
    const q = parse(StatementQuery, query);
    const statement = unwrap(
      await this.s.receivables.statements.get(actor, p.propertyId, p.accountId, { from: q.from, to: q.to }, meta),
    );
    return project(statement, parseList(q.fields));
  }

  /** BIL-13 / ADR-0007: request the rendered PDF of a statement. Idempotency-Key required; the same key replays. */
  @Post(':propertyId/accounts/:accountId/statement-exports')
  @Idempotent({ hashedByController: true })
  async requestExport(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(AccountItemParams, params);
    const b = parse(StatementRangeBody, body);
    const r = unwrap(
      await this.s.receivables.statementExports.request(
        actor,
        p.propertyId,
        p.accountId,
        b,
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** BIL-13 / API-07: one export of the account; its signed link is set once it is rendered. */
  @Get(':propertyId/accounts/:accountId/statement-exports/:exportId')
  async getExport(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(StatementExportItemParams, params);
    const q = parse(ReadParamsSchema, query);
    const exported = unwrap(
      await this.s.receivables.statementExports.get(actor, p.propertyId, p.accountId, p.exportId, meta),
    );
    return project(exported, parseList(q.fields));
  }
}
