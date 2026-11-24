import { Body, Controller, Get, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  ConsumerAccountParams,
  ConsumerExportParams,
  ConsumerInvoiceParams,
  ConsumerListQuery,
  ConsumerReadQuery,
  ConsumerStatementQuery,
  StatementRangeBody,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { ApiError } from '../http/api-error';
import { CurrentActor, Meta } from '../http/decorators';
import { IdempotencyKey, Idempotent, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { pageInfo, parseList, shape } from '../http/shape';
import { SERVICES, type AppServices } from '../composition/tokens';

function project<T extends object>(value: T, fields: Set<string>): Partial<T> {
  return shape(value as unknown as Record<string, unknown>, fields) as Partial<T>;
}

/**
 * I4 slice 7 part 4 (BR-ACC-02, OQ-78, BIL-07, BIL-13): the consumer's documents over /me. The property is named by the
 * `propertyId` query, or it is the active one. A document that is not the consumer's is 404 (the use case logs it once).
 * The controller parses, calls the use case and maps the result; the access rule is in the application layer.
 */
@Controller({ path: 'me', version: '1' })
export class ConsumerDocumentsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  /** The property the request names, or the active one; neither is a validation failure. */
  private propertyOf(actor: Actor, query: { propertyId?: string | undefined }): string {
    const propertyId = query.propertyId ?? actor.activePropertyId;
    if (!propertyId)
      throw new ApiError(400, 'VALIDATION_FAILED', 'Validation failed', [
        { field: 'propertyId', message: 'choose a property, or sign in to one' },
      ]);
    return propertyId;
  }

  /** BR-ACC-02: the accounts the consumer may see in the property (their own member account and their units). */
  @Get('accounts')
  async accounts(@CurrentActor() actor: Actor, @Query() query: unknown, @Meta() meta: RequestMeta) {
    const q = parse(ConsumerListQuery, query);
    const page = unwrap(
      await this.s.receivables.consumer.listAccounts(
        actor,
        this.propertyOf(actor, q),
        { limit: q.limit, cursor: q.cursor },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** BR-ACC-02: one account the consumer may see; any other is 404. */
  @Get('accounts/:accountId')
  async account(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ConsumerAccountParams, params);
    const q = parse(ConsumerReadQuery, query);
    const account = unwrap(
      await this.s.receivables.consumer.getAccount(actor, this.propertyOf(actor, q), p.accountId, meta),
    );
    return project(account, parseList(q.fields));
  }

  /** BR-ACC-02 / OQ-78: the invoices of the consumer's accounts (no drafts; no number filter exists here). */
  @Get('invoices')
  async invoices(@CurrentActor() actor: Actor, @Query() query: unknown, @Meta() meta: RequestMeta) {
    const q = parse(ConsumerListQuery, query);
    const page = unwrap(
      await this.s.receivables.consumer.listInvoices(
        actor,
        this.propertyOf(actor, q),
        { limit: q.limit, cursor: q.cursor },
        meta,
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** BR-ACC-02 / OQ-78: one invoice the consumer may see; `include=lines` embeds its lines. */
  @Get('invoices/:invoiceId')
  async invoice(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ConsumerInvoiceParams, params);
    const q = parse(ConsumerReadQuery, query);
    const invoice = unwrap(
      await this.s.receivables.consumer.getInvoice(
        actor,
        this.propertyOf(actor, q),
        p.invoiceId,
        parseList(q.include).has('lines'),
        meta,
      ),
    );
    return project(invoice, parseList(q.fields));
  }

  /** BIL-07 / API-07: a signed link to the invoice's PDF; 409 INVALID_STATE while it is not rendered. */
  @Get('invoices/:invoiceId/pdf')
  async invoicePdf(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ConsumerInvoiceParams, params);
    const q = parse(ConsumerReadQuery, query);
    return unwrap(await this.s.receivables.consumer.invoicePdf(actor, this.propertyOf(actor, q), p.invoiceId, meta));
  }

  /** BIL-13 / BR-ACC-02: the statement of an account the consumer may see, between two dates (366 days at most). */
  @Get('accounts/:accountId/statement')
  async statement(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ConsumerAccountParams, params);
    const q = parse(ConsumerStatementQuery, query);
    const statement = unwrap(
      await this.s.receivables.consumer.statement(
        actor,
        this.propertyOf(actor, q),
        p.accountId,
        { from: q.from, to: q.to },
        meta,
      ),
    );
    return project(statement, parseList(q.fields));
  }

  /** BIL-13 / ADR-0007: request the PDF of a statement of the consumer's account. Idempotency-Key required. */
  @Post('accounts/:accountId/statement-exports')
  @Idempotent({ hashedByController: true })
  async requestExport(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(ConsumerAccountParams, params);
    const q = parse(ConsumerStatementQuery.pick({ propertyId: true }), query);
    const b = parse(StatementRangeBody, body);
    const r = unwrap(
      await this.s.receivables.consumer.requestExport(
        actor,
        this.propertyOf(actor, q),
        p.accountId,
        b,
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** BIL-13 / API-07: one export of a consumer's account, with its signed link once rendered. */
  @Get('accounts/:accountId/statement-exports/:exportId')
  async getExport(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ConsumerExportParams, params);
    const q = parse(ConsumerReadQuery, query);
    const exported = unwrap(
      await this.s.receivables.consumer.getExport(actor, this.propertyOf(actor, q), p.accountId, p.exportId, meta),
    );
    return project(exported, parseList(q.fields));
  }
}
