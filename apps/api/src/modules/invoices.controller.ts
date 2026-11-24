import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  AccountItemParams,
  CancelInvoiceBody,
  CreateInvoiceBody,
  InvoiceItemParams,
  InvoiceListQuery,
  ListParamsSchema,
  ReadParamsSchema,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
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
 * I4 slice 2 invoicing: ad-hoc invoices (BIL-08), their reads (API-08) and cancellation (BIL-10), and the billable accounts
 * (BR-MNY-04). Controllers parse, call the use case and map the result; permissions, the posting order and every rule live
 * in the application layer (CLAUDE.md section 4). No document number is a lookup key (ADR-0008).
 */
@Controller({ path: 'properties', version: '1' })
export class InvoicesController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  /** OQ-85 / ADR-0007: the request hash of a receivables write is keyed; the presentation layer never holds the key. */
  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  /** API-08: the invoices of the property, a cursor page filtered by account and state. */
  @Get(':propertyId/invoices')
  async list(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(InvoiceListQuery, query);
    const page = unwrap(
      await this.s.receivables.invoices.list(
        actor,
        id,
        { limit: q.limit, cursor: q.cursor },
        {
          accountId: q.accountId,
          status: q.status,
          number: q.number,
          isOverdue: q.isOverdue,
          source: q.source,
          issuedFrom: q.issuedFrom,
          issuedTo: q.issuedTo,
          dueFrom: q.dueFrom,
          dueTo: q.dueTo,
          sort: q.sort,
        },
        meta,
        parseList(q.include).has('lines'),
      ),
    );
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** BIL-08: post an ad-hoc invoice for one unit or one member. Idempotency-Key required (ADR-0007). */
  @Post(':propertyId/invoices')
  @Idempotent({ hashedByController: true })
  async create(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const b = parse(CreateInvoiceBody, body);
    const r = unwrap(
      await this.s.receivables.invoices.create(
        actor,
        id,
        b,
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** BR-ACC-01 / API-08: one invoice; `include=lines` embeds its lines, `fields` trims the answer. */
  @Get(':propertyId/invoices/:invoiceId')
  async get(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(InvoiceItemParams, params);
    const q = parse(ReadParamsSchema, query);
    const invoice = unwrap(
      await this.s.receivables.invoices.get(actor, p.propertyId, p.invoiceId, parseList(q.include).has('lines'), meta),
    );
    return project(invoice, parseList(q.fields));
  }

  /** BIL-10: cancel a posted unpaid invoice with a reason and the version as last read. Idempotency-Key required. */
  @Post(':propertyId/invoices/:invoiceId/cancel')
  @HttpCode(200)
  @Idempotent({ hashedByController: true })
  async cancel(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(InvoiceItemParams, params);
    const b = parse(CancelInvoiceBody, body);
    const r = unwrap(
      await this.s.receivables.invoices.cancel(
        actor,
        p.propertyId,
        p.invoiceId,
        b,
        { key: idem.key, requestHash: this.keyedHash(req, body) },
        meta,
      ),
    );
    return r.body;
  }

  /** BIL-07 / API-07: a signed link to the invoice's rendered PDF; 409 INVALID_STATE while it is not rendered yet. */
  @Get(':propertyId/invoices/:invoiceId/pdf')
  async pdf(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(InvoiceItemParams, params);
    return unwrap(await this.s.receivables.documents.invoicePdf(actor, p.propertyId, p.invoiceId, meta));
  }

  /** BR-MNY-04: the billable accounts of the property, a cursor page. */
  @Get(':propertyId/accounts')
  async listAccounts(
    @CurrentActor() actor: Actor,
    @Param('propertyId', ParseUuidV7Pipe) id: string,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const q = parse(ListParamsSchema, query);
    const page = unwrap(await this.s.receivables.accounts.list(actor, id, { limit: q.limit, cursor: q.cursor }, meta));
    const fields = parseList(q.fields);
    return { items: page.items.map((x) => project(x, fields)), pageInfo: pageInfo(page.nextCursor) };
  }

  /** BR-MNY-04: one billable account with its dues and advance. */
  @Get(':propertyId/accounts/:accountId')
  async getAccount(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Query() query: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(AccountItemParams, params);
    const q = parse(ReadParamsSchema, query);
    const account = unwrap(await this.s.receivables.accounts.get(actor, p.propertyId, p.accountId, meta));
    return project(account, parseList(q.fields));
  }
}
